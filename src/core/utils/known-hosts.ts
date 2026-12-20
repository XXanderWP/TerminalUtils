import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import inquirer from "inquirer";
import { info, panel, success, warn } from "./tui";
import { t } from "./i18n";

function fingerprint(publicKey: string) {
  const [, keyType, encodedKey] = publicKey.trim().split(/\s+/);
  if (!keyType || !encodedKey || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedKey)) {
    return undefined;
  }

  const key = Buffer.from(encodedKey, "base64");
  if (key.length === 0 || key.toString("base64").replace(/=+$/, "") !== encodedKey.replace(/=+$/, "")) {
    return undefined;
  }

  const digest = crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
  return `${keyType} SHA256:${digest}`;
}

function keyLines(content: string, expectedHost?: string) {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line || line.startsWith("#")) {
        return false;
      }
      const [host, keyType, encodedKey] = line.split(/\s+/);
      return Boolean(
        host &&
        (!expectedHost || host === expectedHost) &&
        keyType &&
        /^[A-Za-z0-9@._+-]+$/.test(keyType) &&
        encodedKey &&
        fingerprint(`${keyType} ${encodedKey}`)
      );
    });
}

function hostKeyName(host: string, port: number) {
  return port === 22 ? host : `[${host}]:${port}`;
}

function readExistingKeys(knownHosts: string, hostName: string) {
  if (!fs.existsSync(knownHosts)) {
    return [];
  }

  const result = spawnSync("ssh-keygen", ["-F", hostName, "-f", knownHosts], { encoding: "utf8" });
  if (result.error) {
    throw new Error(t("knownHosts.sshKeygenFailed", result.error.message));
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(t("knownHosts.sshKeygenFailed", result.stderr || String(result.status)));
  }

  return keyLines(result.stdout);
}

function replaceHostKeys(knownHosts: string, hostName: string, newKeys: string[]) {
  const directory = path.dirname(knownHosts);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  let mode = 0o600;
  let currentContent = "";
  const existed = fs.existsSync(knownHosts);
  if (existed) {
    const stat = fs.lstatSync(knownHosts);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(t("knownHosts.invalidFile", knownHosts));
    }
    mode = stat.mode & 0o777;
    currentContent = fs.readFileSync(knownHosts, "utf8");
  }

  const temporary = path.join(directory, `.known_hosts.terminalutils-${process.pid}-${crypto.randomUUID()}`);
  const backup = `${temporary}.old`;
  try {
    fs.writeFileSync(temporary, currentContent, { encoding: "utf8", mode });
    if (currentContent) {
      const remove = spawnSync("ssh-keygen", ["-R", hostName, "-f", temporary], { encoding: "utf8" });
      if (remove.error) {
        throw new Error(t("knownHosts.sshKeygenFailed", remove.error.message));
      }
      if (remove.status !== 0) {
        throw new Error(t("knownHosts.sshKeygenFailed", remove.stderr || String(remove.status)));
      }
    }

    const retained = fs.readFileSync(temporary, "utf8");
    const separator = retained.length > 0 && !retained.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(temporary, `${separator}${newKeys.join("\n")}\n`, "utf8");
    fs.chmodSync(temporary, mode);
    if (existed && fs.existsSync(knownHosts)) {
      if (fs.readFileSync(knownHosts, "utf8") !== currentContent) {
        throw new Error(t("knownHosts.concurrentChange"));
      }
    } else if (existed || fs.existsSync(knownHosts)) {
      throw new Error(t("knownHosts.concurrentChange"));
    }
    fs.renameSync(temporary, knownHosts);
  } finally {
    for (const temporaryFile of [temporary, backup]) {
      if (fs.existsSync(temporaryFile)) {
        fs.unlinkSync(temporaryFile);
      }
    }
  }
}

async function refreshKnownHost(host: string, port = 22) {
  if (!host || /[\s/\0]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(t("knownHosts.invalidTarget"));
  }

  const hostName = hostKeyName(host, port);
  const scan = spawnSync("ssh-keyscan", ["-T", "8", "-p", String(port), host], {
    encoding: "utf8",
    timeout: 12000,
  });
  if (scan.error) {
    throw new Error(t("knownHosts.scanFailed", scan.error.message));
  }

  const scannedKeys = keyLines(scan.stdout, hostName);
  if (scannedKeys.length === 0) {
    throw new Error(t("knownHosts.noKeys", hostName, scan.stderr || ""));
  }

  const knownHosts = path.join(os.homedir(), ".ssh", "known_hosts");
  const existing = readExistingKeys(knownHosts, hostName);
  const existingFingerprints = [...new Set(existing.map((key) => fingerprint(key)).filter(Boolean))] as string[];
  const newFingerprints = [...new Set(scannedKeys.map((key) => fingerprint(key)).filter(Boolean))] as string[];

  warn(t("knownHosts.unverifiedWarning"));
  panel(t("knownHosts.currentFingerprints"), existingFingerprints.length > 0
    ? existingFingerprints
    : [t("knownHosts.noExistingKeys")]);
  panel(t("knownHosts.scannedFingerprints"), newFingerprints);

  if (newFingerprints.every((value) => existingFingerprints.includes(value))) {
    info(t("knownHosts.matches", hostName));
    return true;
  }

  const { accept } = await inquirer.prompt([
    {
      type: "confirm",
      name: "accept",
      message: t("knownHosts.confirmUpdate", hostName),
      default: false,
    },
  ]);
  if (!accept) {
    info(t("knownHosts.canceled"));
    return false;
  }

  replaceHostKeys(knownHosts, hostName, scannedKeys);
  success(t("knownHosts.updated", hostName));
  return true;
}

export { refreshKnownHost };
