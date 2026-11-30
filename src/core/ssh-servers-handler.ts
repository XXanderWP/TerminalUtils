import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import inquirer from "inquirer";
import chalk from "chalk";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import { header, info, warn, error, success, panel, kv, section, bullets, step, spin, menuItem, menuSeparator, badge } from "./utils/tui";
import { t } from "./utils/i18n";
import { DetectApp } from "./utils/path";
import { getSecret, setSecret } from "./utils/secrets";

const scriptDir = __dirname;
const serversFile = path.join(scriptDir, "servers.txt");

function ensureServersFile() {
  if (fs.existsSync(serversFile)) {
    return;
  }

  const content = [
    "# Servers file for TerminalUtils",
    "# Format: Display Name|user@host|@keyring (managed by TerminalUtils)",
    "# Lines starting with '#' are ignored.",
    "",
  ].join("\n");

  fs.writeFileSync(serversFile, content, "utf8");
  info(t("ssh.createdTemplate", serversFile));
}

function loadServers() {
  ensureServersFile();
  const lines = fs.readFileSync(serversFile, "utf8").split(/\r?\n/);
  const servers: SSHServer[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("|")) {
      continue;
    }

    const [name = "", addr = "", storedSecret = ""] = trimmed.split("|").map((part) => part.trim());
    if (!name || !addr) {
      continue;
    }

    servers.push({
      name,
      addr,
      password: storedSecret === "@keyring" ? getSecret(`ssh:${addr}`) || undefined : undefined,
    });
  }

  return servers;
}

function saveServer(server: SSHServer) {
  if (server.password) {
    setSecret(`ssh:${server.addr}`, server.password);
  }
  const line = [server.name, server.addr, ...(server.password ? ["@keyring"] : [])].join("|");
  fs.appendFileSync(serversFile, `${line}\n`, "utf8");
}

function extractHost(addr: string) {
  const normalized = addr.includes("@") ? addr.split("@")[1] : addr;
  return normalized.includes(":") ? normalized.split(":")[0] : normalized;
}

function hasBinary(binary: string) {
  const check = spawnSync(binary, ["--version"], { stdio: "ignore" });
  return check.status === 0;
}

function probeSsh(addr: string) {
  const probe = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=yes", addr, "true"],
    { encoding: "utf8" }
  );

  return {
    ok: probe.status === 0,
    stderr: probe.stderr || "",
  };
}

function removeKnownHost(host: string) {
  const byKeygen = spawnSync("ssh-keygen", ["-R", host], { stdio: "ignore" });
  if (byKeygen.status === 0) {
    success(t("ssh.removedKnownHostKeygen", host));
    return;
  }

  const knownHosts = path.join(os.homedir(), ".ssh", "known_hosts");
  if (!fs.existsSync(knownHosts)) {
    warn(t("ssh.noKnownHosts", knownHosts));
    return;
  }

  const lines = fs.readFileSync(knownHosts, "utf8").split(/\r?\n/);
  const filtered = lines.filter((line) => !line.includes(host));
  fs.writeFileSync(knownHosts, `${filtered.join("\n")}\n`, "utf8");
  success(t("ssh.removedKnownHostLines", host, knownHosts));
}

function runSsh(server: SSHServer) {
  const platform = process.platform;

  if (server.password) {
    if (platform === "win32" && hasBinary("plink")) {
      spawnSync("plink", [server.addr, "-pw", server.password], { stdio: "inherit" });
      return;
    }

    if (platform !== "win32" && hasBinary("sshpass")) {
      spawnSync("sshpass", ["-p", server.password, "ssh", server.addr], { stdio: "inherit" });
      return;
    }

    warn(t("ssh.noPasswordHelper"));
  }

  spawnSync("ssh", [server.addr], { stdio: "inherit" });
}

async function clearKnownHosts() {
  const knownHosts = path.join(os.homedir(), ".ssh", "known_hosts");
  const { proceed } = await inquirer.prompt([
    {
      type: "confirm",
      name: "proceed",
      message: t("ssh.clearKnownHostsConfirm"),
      default: false,
    },
  ]);

  if (!proceed) {
    info(t("common.canceled"));
    return;
  }

  fs.mkdirSync(path.dirname(knownHosts), { recursive: true });
  fs.writeFileSync(knownHosts, "", "utf8");
  success(t("ssh.clearedKnownHosts", knownHosts));
}

async function addServer() {
  const answers = await inquirer.prompt([
    {
      type: "input",
      name: "name",
      message: t("ssh.displayName"),
      validate: (value) => (value.trim().length > 0 ? true : t("ssh.displayNameRequired")),
    },
    {
      type: "input",
      name: "host",
      message: t("ssh.host"),
      validate: (value) => (value.trim().length > 0 ? true : t("ssh.hostRequired")),
    },
    {
      type: "input",
      name: "user",
      message: t("ssh.user"),
      validate: (value) => (value.trim().length > 0 ? true : t("ssh.userRequired")),
    },
    {
      type: "password",
      name: "password",
      message: t("ssh.passwordPrompt"),
      mask: "*",
    },
  ]);

  saveServer({
    name: answers.name.trim(),
    addr: `${answers.user.trim()}@${answers.host.trim()}`,
    password: answers.password.trim() || null,
  });

  success(t("ssh.added"));
}

async function runSshServersMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  await header("TerminalUtils", t("ssh.subtitle"));

  while (true) {
    const servers = loadServers();
    panel(t("ssh.savedServers"), [
      kv(t("ssh.available"), String(servers.length)),
      kv(t("common.configFile"), serversFile),
      servers.length === 0 ? t("ssh.emptyHint") : t("ssh.readyHint"),
    ]);
    section(t("ssh.actionsTitle"), t("ssh.actionsDescription"));
    if (servers.length > 0) {
      bullets([
        t("ssh.tipKeyring"),
        t("ssh.tipHostKey"),
      ]);
    }

    const choices: any[] = servers.map((server, index) => ({
      name: menuItem(server.password ? "🔐" : "🖥 ", server.name, server.addr),
      value: `server:${index}`,
    }));

    choices.push(
      menuSeparator(),
      { name: menuItem("➕", t("ssh.add"), t("ssh.addHint")), value: "add" },
      { name: menuItem("🧹", t("ssh.clear"), t("ssh.clearHint")), value: "clear" },
      { name: menuItem("↩ ", t("common.back")), value: "back" }
    );

    const { selected } = await inquirer.prompt([
      {
        type: "list",
        name: "selected",
        message: t("ssh.prompt"),
        loop: false,
        choices,
      },
    ]);

    if (selected === "back") {
      return;
    }

    if (selected === "add") {
      await addServer();
      continue;
    }

    if (selected === "clear") {
      await clearKnownHosts();
      continue;
    }

    const index = Number.parseInt(selected.replace("server:", ""), 10);
    const server = servers[index];
    if (!server) {
      error(t("ssh.invalidSelection"));
      continue;
    }

    panel(t("ssh.target"), [
      kv(t("common.name"), chalk.bold(server.name)),
      kv(t("ssh.address"), server.addr),
      kv(t("ssh.auth"), server.password ? badge(t("ssh.authPassword"), "#f4b860") : badge(t("ssh.authKeys"), "#6dd3ce")),
    ]);
    step(t("ssh.connect"), server.addr);
    const probe = await spin(t("ssh.probing", server.addr), () => probeSsh(server.addr));
    if (probe.ok) {
      runSsh(server);
      continue;
    }

    const stderr = probe.stderr.toUpperCase();
    if (
      stderr.includes("REMOTE HOST IDENTIFICATION HAS CHANGED") ||
      stderr.includes("HOST KEY VERIFICATION FAILED")
    ) {
      const host = extractHost(server.addr);
      warn(t("ssh.hostMismatch", host));
      panel(t("ssh.hostVerification"), [
        t("ssh.hostVerificationLine1"),
        t("ssh.hostVerificationLine2"),
      ], { borderColor: "yellow" });
      const { fixHost } = await inquirer.prompt([
        {
          type: "confirm",
          name: "fixHost",
          message: t("ssh.fixHostConfirm", host),
          default: false,
        },
      ]);

      if (fixHost) {
        removeKnownHost(host);
        runSsh(server);
      }
      continue;
    }

    error(probe.stderr || t("ssh.connectFailed"));
  }
}

if (DetectApp() === "ssh") {
  runSshServersMenu().catch((runError) => {
    error(runError.message);
    process.exit(1);
  });
}

export {
  runSshServersMenu,
};
