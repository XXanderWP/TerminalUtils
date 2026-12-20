import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import inquirer from "inquirer";
import chalk from "chalk";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import { error, header, info, kv, menuItem, menuSeparator, panel, section, success, warn } from "./utils/tui";
import { t } from "./utils/i18n";
import { refreshKnownHost } from "./utils/known-hosts";

interface RemoteServer {
  unit: string;
  unitPath: string;
  name: string;
  host: string;
  port: number;
  username: string;
  remotePath: string;
  mountPoint: string;
  sshfsOptions: string[];
  agentSocket: string;
  serviceType: "simple" | "oneshot";
  restartPolicy: string;
  restartSec: string;
  active: boolean;
  state: string;
  enabled: boolean;
  supported: boolean;
}

interface RemoteServerInput {
  name: string;
  host: string;
  port: number;
  username: string;
  remotePath: string;
  mountPoint: string;
  sshfsOptions: string[];
  agentSocket: string;
}

const userUnitDirectory = path.join(
  process.env.XDG_CONFIG_HOME ? path.resolve(process.env.XDG_CONFIG_HOME) : path.join(os.homedir(), ".config"),
  "systemd",
  "user"
);
const defaultAgentSocket = "%h/.var/app/com.bitwarden.desktop/data/.bitwarden-ssh-agent.sock";
const defaultSshfsOptions = ["reconnect", "ServerAliveInterval=15", "ServerAliveCountMax=3"];

function runSystemctl(args: string[]) {
  const result = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
  if (result.error) {
    throw new Error(t("remoteStorage.commandFailed", result.error.message));
  }
  if (result.status !== 0) {
    throw new Error(t("remoteStorage.commandFailed", result.stderr || result.stdout || String(result.status)));
  }
  return result.stdout.trim();
}

function trySystemctl(args: string[]) {
  const result = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
  if (result.error) {
    throw new Error(t("remoteStorage.commandFailed", result.error.message));
  }
  return result;
}

function diagnoseServiceFailure(output: string) {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|HOST KEY VERIFICATION FAILED/i.test(output)) {
    return t("remoteStorage.diagnosisHostKey");
  }
  if (/ssh_askpass|SSH_AUTH_SOCK|agent refused/i.test(output)) {
    return t("remoteStorage.diagnosisAgent");
  }
  if (/Permission denied\s*\(publickey|Permission denied/i.test(output)) {
    return t("remoteStorage.diagnosisAuthentication");
  }
  if (/No route to host|Network is unreachable|Connection timed out|Connection refused|Could not resolve hostname|Name or service not known/i.test(output)) {
    return t("remoteStorage.diagnosisNetwork");
  }
  if (/read: Connection reset by peer|Connection reset by peer/i.test(output)) {
    return t("remoteStorage.diagnosisReset");
  }
  return "";
}

function serviceStartFailure(unit: string, commandError: string) {
  const journal = spawnSync(
    "journalctl",
    ["--user", "-u", unit, "--since", "5 minutes ago", "-n", "40", "--no-pager", "-o", "cat"],
    { encoding: "utf8", timeout: 12000 }
  );
  const journalLines = journal.stdout
    ? journal.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-8)
    : [];
  const journalOutput = journalLines.map((line) => line.slice(0, 500)).join("\n");
  const journalError = journal.error?.message || journal.stderr || "";
  const diagnosis = diagnoseServiceFailure(`${commandError}\n${journalOutput}`);
  const details = [
    t("remoteStorage.startFailure", unit),
    diagnosis,
    t("remoteStorage.journalHeader"),
    journalOutput || journalError || t("remoteStorage.journalEmpty"),
    commandError ? t("remoteStorage.systemctlDetail", commandError) : "",
  ].filter(Boolean);

  return details.join("\n");
}

function startSystemdService(unit: string) {
  const result = spawnSync("systemctl", ["--user", "start", unit], { encoding: "utf8" });
  if (result.error) {
    throw new Error(serviceStartFailure(unit, result.error.message));
  }
  if (result.status !== 0) {
    throw new Error(serviceStartFailure(unit, result.stderr || result.stdout || String(result.status)));
  }
}

function getServiceState(unit: string) {
  const activeResult = trySystemctl(["is-active", unit]);
  const state = activeResult.stdout.trim() || (activeResult.status === 0 ? "active" : "inactive");
  const active = activeResult.status === 0;
  const enablement = trySystemctl(["is-enabled", unit]);
  return {
    active,
    state,
    enabled: enablement.status === 0 && /^(enabled|enabled-runtime|linked|linked-runtime)$/.test(enablement.stdout.trim()),
  };
}

function parseExecArguments(command: string) {
  const args: string[] = [];
  let token = "";
  let inQuotes = false;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (escaped) {
      if (character === "x" && /^[0-9a-f]{2}$/i.test(command.slice(index + 1, index + 3))) {
        token += String.fromCharCode(Number.parseInt(command.slice(index + 1, index + 3), 16));
        index += 2;
      } else {
        token += character;
      }
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === "\"") {
      inQuotes = !inQuotes;
    } else if (/\s/.test(character) && !inQuotes) {
      if (token) {
        args.push(token);
        token = "";
      }
    } else {
      token += character;
    }
  }

  if (escaped || inQuotes) {
    return [];
  }
  if (token) {
    args.push(token);
  }
  return args;
}

function getUnitValue(contents: string, sectionName: string, property: string) {
  let currentSection = "";
  for (const line of contents.split(/\r?\n/)) {
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      continue;
    }
    if (currentSection !== sectionName) {
      continue;
    }
    const propertyMatch = line.match(new RegExp(`^\\s*${property}\\s*=(.*)$`));
    if (propertyMatch) {
      return propertyMatch[1].trim();
    }
  }
  return "";
}

function parseRemoteSource(source: string) {
  const match = source.match(/^(?:([^@/:]+)@)?(\[[^\]]+\]|[^:/]+):(.+)$/);
  if (!match) {
    return undefined;
  }
  const host = match[2].startsWith("[") ? match[2].slice(1, -1) : match[2];
  return {
    username: match[1] || "",
    host,
    remotePath: match[3],
  };
}

function parseUnit(unit: string, unitPath: string, contents: string, state: ReturnType<typeof getServiceState>): RemoteServer | undefined {
  const command = getUnitValue(contents, "Service", "ExecStart");
  const args = parseExecArguments(command);
  const sourceIndex = args.findIndex((argument) => parseRemoteSource(argument));
  const serviceType = getUnitValue(contents, "Service", "Type");
  const mountPoint = args.find((argument, index) => index > sourceIndex && path.isAbsolute(argument));
  if (
    sourceIndex < 0 ||
    !mountPoint ||
    (serviceType && serviceType !== "simple" && serviceType !== "oneshot")
  ) {
    return undefined;
  }

  const source = parseRemoteSource(args[sourceIndex]);
  if (!source) {
    return undefined;
  }
  const portArg = args.findIndex((argument) => argument === "-p" || argument === "--port");
  let port = 22;
  if (portArg >= 0 && args[portArg + 1]) {
    port = Number.parseInt(args[portArg + 1], 10);
  }
  const options: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-o" && args[index + 1]) {
      options.push(...args[index + 1].split(",").filter(Boolean));
      index += 1;
    } else if (args[index].startsWith("-o") && args[index].length > 2) {
      options.push(...args[index].slice(2).split(",").filter(Boolean));
    }
  }
  const optionPort = options.find((option) => /^port=\d+$/.test(option));
  if (portArg < 0 && optionPort) {
    port = Number.parseInt(optionPort.slice("port=".length), 10);
  }
  const normalizedOptions = options.filter((option) => !/^port=\d+$/.test(option));
  const environment = parseExecArguments(getUnitValue(contents, "Service", "Environment"));
  const socket = environment.find((value) => value.startsWith("SSH_AUTH_SOCK="))?.slice("SSH_AUTH_SOCK=".length) || "";
  const parsedServiceType = serviceType === "oneshot" ? "oneshot" : "simple";
  const name = getUnitValue(contents, "Unit", "Description") || unit;

  return {
    unit,
    unitPath,
    name,
    host: source.host,
    port,
    username: source.username,
    remotePath: source.remotePath,
    mountPoint,
    sshfsOptions: normalizedOptions.length > 0 ? normalizedOptions : defaultSshfsOptions,
    agentSocket: socket,
    serviceType: parsedServiceType,
    restartPolicy: getUnitValue(contents, "Service", "Restart"),
    restartSec: getUnitValue(contents, "Service", "RestartSec"),
    active: state.active,
    state: state.state,
    enabled: state.enabled,
    supported: true,
  };
}

function loadRemoteServers() {
  if (!fs.existsSync(userUnitDirectory)) {
    return [];
  }
  const units = fs.readdirSync(userUnitDirectory)
    .filter((name) => /^sshfs-.+\.service$/.test(name))
    .sort((a, b) => a.localeCompare(b));

  return units.map((unit) => {
    const unitPath = path.join(userUnitDirectory, unit);
    const contents = fs.readFileSync(unitPath, "utf8");
    const state = getServiceState(unit);
    const parsed = parseUnit(unit, unitPath, contents, state);
    if (parsed) {
      return parsed;
    }
    return {
      unit,
      unitPath,
      name: getUnitValue(contents, "Unit", "Description") || unit,
      host: "",
      port: 22,
      username: "",
      remotePath: "",
      mountPoint: "",
      sshfsOptions: [],
      agentSocket: "",
      serviceType: "simple" as const,
      restartPolicy: "",
      restartSec: "",
      active: state.active,
      state: state.state,
      enabled: state.enabled,
      supported: false,
    };
  });
}

function validateName(value: string) {
  return value.trim() && !/[\r\n\0]/.test(value) ? true : t("remoteStorage.nameRequired");
}

function validateHost(value: string) {
  const host = value.trim();
  const valid = !/[\s/\\\0]/.test(host) && (net.isIP(host) !== 0 || /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.?$/.test(host));
  return valid ? true : t("remoteStorage.hostInvalid");
}

function validateUsername(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_.-]*\$?$/.test(value.trim()) ? true : t("remoteStorage.usernameInvalid");
}

function validateRemotePath(value: string) {
  return value.startsWith("/") && !/[\r\n\0]/.test(value) ? true : t("remoteStorage.remotePathInvalid");
}

function validateMountPoint(value: string) {
  return path.isAbsolute(value) && path.resolve(value) === value && value !== "/" && !/[\r\n\0]/.test(value)
    ? true
    : t("remoteStorage.mountPointInvalid");
}

function validateOptions(value: string) {
  const options = value.split(",").map((option) => option.trim()).filter(Boolean);
  const valid = options.every((option) =>
    /^[A-Za-z0-9_.=:+/-]+$/.test(option) &&
    !/^(?:password(?:_|=|$)|ssh_command(?:=|$)|port=)/i.test(option)
  );
  return valid ? true : t("remoteStorage.optionsInvalid");
}

function validatePort(value: string) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? true : t("remoteStorage.portInvalid");
}

function slugify(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

function mountFolderName(value: string) {
  return value.replace(/[^A-Za-z0-9._ -]+/g, "").trim() || "Remote";
}

function validateInput(input: RemoteServerInput) {
  const validations = [
    validateName(input.name),
    validateHost(input.host),
    validateUsername(input.username),
    validateRemotePath(input.remotePath),
    validateMountPoint(input.mountPoint),
    validatePort(String(input.port)),
    validateOptions(input.sshfsOptions.join(",")),
  ];
  const failure = validations.find((result) => result !== true);
  if (failure) {
    throw new Error(String(failure));
  }
  if (input.agentSocket && /[\r\n\0]/.test(input.agentSocket)) {
    throw new Error(t("remoteStorage.agentSocketInvalid"));
  }
}

async function promptServerFields(existing?: RemoteServer): Promise<RemoteServerInput> {
  const answers = await inquirer.prompt([
    {
      type: "input",
      name: "name",
      message: t("remoteStorage.name"),
      default: existing?.name,
      validate: validateName,
    },
    {
      type: "input",
      name: "host",
      message: t("remoteStorage.host"),
      default: existing?.host,
      validate: validateHost,
    },
    {
      type: "input",
      name: "port",
      message: t("remoteStorage.port"),
      default: String(existing?.port || 22),
      validate: validatePort,
      filter: (value: string) => Number(value),
    },
    {
      type: "input",
      name: "username",
      message: t("remoteStorage.username"),
      default: existing?.username,
      validate: validateUsername,
    },
    {
      type: "input",
      name: "remotePath",
      message: t("remoteStorage.remotePath"),
      default: existing?.remotePath || "/",
      validate: validateRemotePath,
    },
    {
      type: "input",
      name: "mountPoint",
      message: t("remoteStorage.mountPoint"),
      default: existing?.mountPoint || ((answers: { name?: string }) => path.join("/Servers", mountFolderName(answers.name || "Remote"))),
      validate: validateMountPoint,
    },
    {
      type: "input",
      name: "sshfsOptions",
      message: t("remoteStorage.options"),
      default: existing?.sshfsOptions.join(",") || defaultSshfsOptions.join(","),
      validate: validateOptions,
      filter: (value: string) => value.split(",").map((option) => option.trim()).filter(Boolean),
    },
    {
      type: "input",
      name: "agentSocket",
      message: t("remoteStorage.agentSocket"),
      default: existing?.agentSocket || process.env.SSH_AUTH_SOCK || defaultAgentSocket,
      validate: (value: string) => !/[\r\n\0]/.test(value) || t("remoteStorage.agentSocketInvalid"),
    },
  ]);
  const input: RemoteServerInput = {
    ...answers,
    name: answers.name.trim(),
    host: answers.host.trim(),
    port: Number(answers.port),
    username: answers.username.trim(),
    remotePath: answers.remotePath.trim(),
    mountPoint: answers.mountPoint.trim(),
    sshfsOptions: answers.sshfsOptions,
    agentSocket: answers.agentSocket.trim(),
  };
  validateInput(input);
  return input;
}

function quoteSystemdArgument(argument: string) {
  const escaped = argument
    .replace(/%/g, "%%")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"");
  return `"${escaped}"`;
}

function findExecutable(binary: string) {
  for (const directory of (process.env.PATH || "").split(path.delimiter)) {
    const candidate = path.join(directory, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Check the next PATH entry.
    }
  }
  throw new Error(t("remoteStorage.binaryMissing", binary));
}

function renderUnit(
  input: RemoteServerInput,
  serviceType: "simple" | "oneshot",
  restartPolicy = serviceType === "simple" ? "on-failure" : "",
  restartSec = serviceType === "simple" ? "10" : ""
) {
  const sshfs = findExecutable("sshfs");
  const fusermount = (() => {
    try {
      return findExecutable("fusermount3");
    } catch {
      return findExecutable("fusermount");
    }
  })();
  const remoteHost = input.host.includes(":") ? `[${input.host}]` : input.host;
  const remote = `${input.username}@${remoteHost}:${input.remotePath}`;
  const command = [
    sshfs,
    ...(serviceType === "simple" ? ["-f"] : []),
    "-p",
    String(input.port),
    remote,
    input.mountPoint,
    ...(input.sshfsOptions.length > 0 ? ["-o", input.sshfsOptions.join(",")] : []),
  ].map(quoteSystemdArgument).join(" ");
  const agentEnvironment = input.agentSocket
    ? `Environment="${`SSH_AUTH_SOCK=${input.agentSocket}`.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"\n`
    : "";
  const serviceTypeLines = [
    serviceType === "oneshot" ? "RemainAfterExit=yes" : "",
    restartPolicy ? `Restart=${restartPolicy}` : "",
    restartSec ? `RestartSec=${restartSec}` : "",
  ].filter(Boolean).join("\n");

  return [
    "[Unit]",
    `Description=${input.name.replace(/%/g, "%%")}`,
    "After=network-online.target",
    "",
    "[Service]",
    `Type=${serviceType}`,
    serviceTypeLines,
    agentEnvironment.trimEnd(),
    `ExecStartPre=${quoteSystemdArgument(findExecutable("mkdir"))} -p ${quoteSystemdArgument(input.mountPoint)}`,
    `ExecStart=${command}`,
    `ExecStop=${quoteSystemdArgument(fusermount)} -u ${quoteSystemdArgument(input.mountPoint)}`,
    "TimeoutStartSec=90",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].filter((line) => line !== "").join("\n");
}

function writeUnit(unitPath: string, contents: string) {
  fs.mkdirSync(path.dirname(unitPath), { recursive: true, mode: 0o755 });
  const temporary = `${unitPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { encoding: "utf8", mode: 0o644 });
    fs.renameSync(temporary, unitPath);
  } finally {
    if (fs.existsSync(temporary)) {
      fs.unlinkSync(temporary);
    }
  }
}

function findmnt(mountPoint: string, sshfsOnly = false) {
  const args = ["--noheadings", "--mountpoint", mountPoint];
  if (sshfsOnly) {
    args.splice(1, 0, "--types", "fuse.sshfs");
  }
  const result = spawnSync("findmnt", args, {
    encoding: "utf8",
  });
  if (result.error) {
    throw new Error(t("remoteStorage.commandFailed", result.error.message));
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(t("remoteStorage.commandFailed", result.stderr || String(result.status)));
  }
  return result.status === 0;
}

function listMountTargets() {
  const mountInfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
  return new Set(
    mountInfo.split(/\r?\n/).filter(Boolean).map((line) => {
      const mountPoint = line.split(" ")[4] || "";
      return path.resolve(mountPoint.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8))
      ));
    })
  );
}

function assertNoNestedMounts(root: string, target: string, rootDevice: number, mountTargets: Set<string>) {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(t("remoteStorage.deletePathInvalid", target));
  }

  const stat = fs.lstatSync(target);
  if (stat.dev !== rootDevice || mountTargets.has(path.resolve(target))) {
    throw new Error(t("remoteStorage.nestedMount", target));
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const child of fs.readdirSync(target)) {
      assertNoNestedMounts(root, path.join(target, child), rootDevice, mountTargets);
    }
  }
}

function removeLocalEntry(root: string, target: string, rootDevice: number, mountTargets: Set<string>) {
  const stat = fs.lstatSync(target);
  if (stat.dev !== rootDevice) {
    throw new Error(t("remoteStorage.nestedMount", target));
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fs.rmSync(target);
    return;
  }
  if (mountTargets.has(path.resolve(target))) {
    throw new Error(t("remoteStorage.nestedMount", target));
  }

  for (const child of fs.readdirSync(target)) {
    removeLocalEntry(root, path.join(target, child), rootDevice, mountTargets);
  }
  fs.rmdirSync(target);
}

async function ensureMountPoint(mountPoint: string) {
  if (findmnt(mountPoint)) {
    throw new Error(t("remoteStorage.mountAlreadyActive", mountPoint));
  }

  if (fs.existsSync(mountPoint)) {
    const stat = fs.lstatSync(mountPoint);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(t("remoteStorage.mountNotDirectory", mountPoint));
    }
    const entries = fs.readdirSync(mountPoint);
    if (entries.length > 0) {
      const { action } = await inquirer.prompt([
        {
          type: "list",
          name: "action",
          message: t("remoteStorage.mountNotEmptyAction", mountPoint),
          loop: false,
          choices: [
            { name: t("remoteStorage.hideLocalContents"), value: "hide" },
            { name: t("remoteStorage.deleteLocalContents"), value: "delete" },
          ],
        },
      ]);
      if (action === "delete") {
        if (fs.realpathSync(mountPoint) !== path.resolve(mountPoint)) {
          throw new Error(t("remoteStorage.mountSymlink", mountPoint));
        }
        const displayedEntries = [...entries].sort();
        panel(t("remoteStorage.localContents"), [
          t("remoteStorage.localContentsCount", entries.length),
          ...displayedEntries.slice(0, 20).map((entry) => JSON.stringify(entry)),
          ...(entries.length > 20 ? [t("remoteStorage.moreLocalContents", entries.length - 20)] : []),
        ]);
        const { proceed } = await inquirer.prompt([
          {
            type: "confirm",
            name: "proceed",
            message: t("remoteStorage.deleteLocalContentsConfirm", mountPoint, entries.length),
            default: false,
          },
        ]);
        if (!proceed) {
          info(t("common.canceled"));
          return undefined;
        }

        const mountTargets = listMountTargets();
        if (mountTargets.has(path.resolve(mountPoint)) || JSON.stringify([...fs.readdirSync(mountPoint)].sort()) !== JSON.stringify(displayedEntries)) {
          throw new Error(t("remoteStorage.localContentsChanged", mountPoint));
        }
        const rootDevice = fs.lstatSync(mountPoint).dev;
        for (const entry of displayedEntries) {
          assertNoNestedMounts(mountPoint, path.join(mountPoint, entry), rootDevice, mountTargets);
        }
        for (const entry of displayedEntries) {
          removeLocalEntry(mountPoint, path.join(mountPoint, entry), rootDevice, mountTargets);
        }
      } else {
        info(t("remoteStorage.localContentsHidden", mountPoint));
      }
      return false;
    }
    return false;
  }

  fs.mkdirSync(mountPoint, { recursive: true, mode: 0o755 });
  return true;
}

async function waitForMountState(mountPoint: string, mounted: boolean) {
  const deadline = Date.now() + 5000;
  while (Date.now() <= deadline) {
    if (findmnt(mountPoint, mounted) === mounted) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(t(mounted ? "remoteStorage.mountVerificationFailed" : "remoteStorage.unmountVerificationFailed", mountPoint));
}

function verifyMounted(mountPoint: string, unit: string) {
  return waitForMountState(mountPoint, true).catch((mountError) => {
    throw new Error(serviceStartFailure(
      unit,
      mountError instanceof Error ? mountError.message : String(mountError)
    ));
  });
}

function verifyUnmounted(mountPoint: string) {
  return waitForMountState(mountPoint, false);
}

function statusLabel(server: RemoteServer) {
  return [
    server.state === "active"
      ? t("remoteStorage.active")
      : server.state === "failed"
        ? t("remoteStorage.failed")
        : server.state === "activating"
          ? t("remoteStorage.activating")
          : server.state === "deactivating"
            ? t("remoteStorage.deactivating")
            : server.state === "inactive"
              ? t("remoteStorage.inactive")
              : server.state,
    server.enabled ? t("remoteStorage.enabled") : t("remoteStorage.disabled"),
  ].join(" · ");
}

async function addRemoteServer() {
  const input = await promptServerFields();
  const id = slugify(input.name) || `remote-${crypto.randomUUID().slice(0, 8)}`;
  const unit = `sshfs-${id}.service`;
  const unitPath = path.join(userUnitDirectory, unit);
  if (fs.existsSync(unitPath)) {
    throw new Error(t("remoteStorage.unitExists", unit));
  }

  const contents = renderUnit(input, "simple");
  if (!(await refreshKnownHost(input.host, input.port))) {
    return;
  }
  const createdMountPoint = await ensureMountPoint(input.mountPoint);
  if (createdMountPoint === undefined) {
    return;
  }
  writeUnit(unitPath, contents);
  try {
    runSystemctl(["daemon-reload"]);
    startSystemdService(unit);
    await verifyMounted(input.mountPoint, unit);
  } catch (startError) {
    const failures: string[] = [startError instanceof Error ? startError.message : String(startError)];
    try {
      const stopped = trySystemctl(["stop", unit]);
      if (stopped.status !== 0) {
        throw new Error(stopped.stderr || stopped.stdout || String(stopped.status));
      }
      await verifyUnmounted(input.mountPoint);
      fs.unlinkSync(unitPath);
      runSystemctl(["daemon-reload"]);
      runSystemctl(["reset-failed", unit]);
      if (createdMountPoint && fs.existsSync(input.mountPoint) && fs.readdirSync(input.mountPoint).length === 0) {
        fs.rmdirSync(input.mountPoint);
      }
    } catch (rollbackError) {
      failures.push(t("remoteStorage.rollbackFailed", rollbackError instanceof Error ? rollbackError.message : String(rollbackError)));
    }
    throw new Error(failures.join("\n"));
  }

  success(t("remoteStorage.added", input.name));
  const { enableAtLogin } = await inquirer.prompt([
    {
      type: "confirm",
      name: "enableAtLogin",
      message: t("remoteStorage.enableAtLoginConfirm"),
      default: false,
    },
  ]);
  if (enableAtLogin) {
    runSystemctl(["enable", unit]);
    success(t("remoteStorage.enabledMessage", input.name));
  }
}

async function editRemoteServer(server: RemoteServer) {
  if (!server.supported) {
    throw new Error(t("remoteStorage.editUnsupported"));
  }
  const input = await promptServerFields(server);
  if (input.host !== server.host || input.port !== server.port) {
    if (!(await refreshKnownHost(input.host, input.port))) {
      return;
    }
  }
  const oldContents = fs.readFileSync(server.unitPath, "utf8");
  const wasActive = server.active;
  if (input.mountPoint !== server.mountPoint && (await ensureMountPoint(input.mountPoint)) === undefined) {
    return;
  }
  if (wasActive) {
    runSystemctl(["stop", server.unit]);
    await verifyUnmounted(server.mountPoint);
  }

  try {
    writeUnit(server.unitPath, renderUnit(input, server.serviceType, server.restartPolicy, server.restartSec));
    runSystemctl(["daemon-reload"]);
    if (wasActive) {
      startSystemdService(server.unit);
      await verifyMounted(input.mountPoint, server.unit);
    }
  } catch (editError) {
    const failures: string[] = [editError instanceof Error ? editError.message : String(editError)];
    try {
      if (wasActive) {
        runSystemctl(["stop", server.unit]);
        await verifyUnmounted(input.mountPoint);
      }
      writeUnit(server.unitPath, oldContents);
      runSystemctl(["daemon-reload"]);
      if (wasActive) {
        startSystemdService(server.unit);
        await verifyMounted(server.mountPoint, server.unit);
      }
    } catch (rollbackError) {
      failures.push(t("remoteStorage.rollbackFailed", rollbackError instanceof Error ? rollbackError.message : String(rollbackError)));
    }
    throw new Error(failures.join("\n"));
  }
  success(t("remoteStorage.edited", input.name));
}

async function removeRemoteServer(server: RemoteServer) {
  const { proceed } = await inquirer.prompt([
    {
      type: "confirm",
      name: "proceed",
      message: t("remoteStorage.removeConfirm", server.name, server.unit),
      default: false,
    },
  ]);
  if (!proceed) {
    info(t("common.canceled"));
    return;
  }

  if (server.active) {
    runSystemctl(["stop", server.unit]);
  }
  if (server.mountPoint) {
    await verifyUnmounted(server.mountPoint);
  }
  if (server.enabled) {
    runSystemctl(["disable", server.unit]);
  }
  fs.unlinkSync(server.unitPath);
  runSystemctl(["daemon-reload"]);
  runSystemctl(["reset-failed", server.unit]);
  success(t("remoteStorage.removed", server.name));
}

async function toggleService(server: RemoteServer) {
  if (server.active) {
    runSystemctl(["stop", server.unit]);
    if (server.mountPoint) {
      await verifyUnmounted(server.mountPoint);
    }
    success(t("remoteStorage.stopped", server.name));
    return;
  }

  if (server.supported) {
    if ((await ensureMountPoint(server.mountPoint)) === undefined) {
      return;
    }
  }
  startSystemdService(server.unit);
  if (server.supported) {
    await verifyMounted(server.mountPoint, server.unit);
  }
  success(t("remoteStorage.started", server.name));
}

async function toggleEnablement(server: RemoteServer) {
  if (server.enabled) {
    runSystemctl(["disable", server.unit]);
    success(t("remoteStorage.disabledMessage", server.name));
    return;
  }
  if (!server.active) {
    if (!server.supported) {
      throw new Error(t("remoteStorage.enableUnsupportedInactive"));
    }
    if ((await ensureMountPoint(server.mountPoint)) === undefined) {
      return;
    }
    startSystemdService(server.unit);
    await verifyMounted(server.mountPoint, server.unit);
  }
  runSystemctl(["enable", server.unit]);
  success(t("remoteStorage.enabledMessage", server.name));
}

async function manageRemoteServer(server: RemoteServer) {
  while (true) {
    panel(t("remoteStorage.serverDetails"), [
      kv(t("common.name"), chalk.bold(server.name)),
      kv(t("remoteStorage.host"), server.host || t("remoteStorage.unknown")),
      kv(t("remoteStorage.username"), server.username || t("remoteStorage.unknown")),
      kv(t("remoteStorage.remotePath"), server.remotePath || t("remoteStorage.unknown")),
      kv(t("remoteStorage.mountPoint"), server.mountPoint || t("remoteStorage.unknown")),
      kv(t("remoteStorage.unit"), server.unit),
      kv(t("remoteStorage.status"), statusLabel(server)),
    ]);
    if (!server.supported) {
      warn(t("remoteStorage.unsupportedUnit"));
    }

    const choices: any[] = [
      { name: menuItem(server.active ? "⏹" : "▶", server.active ? t("remoteStorage.stop") : t("remoteStorage.start")), value: "service" },
      { name: menuItem(server.enabled ? "◼" : "☑", server.enabled ? t("remoteStorage.disable") : t("remoteStorage.enable")), value: "enablement" },
    ];
    if (server.supported) {
      choices.push(
        { name: menuItem("✏", t("remoteStorage.edit")), value: "edit" },
        { name: menuItem("🔑", t("remoteStorage.refreshHostKey")), value: "host-key" }
      );
    }
    choices.push(
      { name: menuItem("🗑", t("remoteStorage.remove")), value: "remove" },
      menuSeparator(),
      { name: menuItem("↩", t("common.back")), value: "back" }
    );

    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: t("remoteStorage.serverPrompt"),
        loop: false,
        choices,
      },
    ]);
    if (action === "back") {
      return;
    }
    try {
      if (action === "service") {
        await toggleService(server);
      } else if (action === "enablement") {
        await toggleEnablement(server);
      } else if (action === "edit") {
        await editRemoteServer(server);
      } else if (action === "remove") {
        await removeRemoteServer(server);
        return;
      } else if (action === "host-key") {
        await refreshKnownHost(server.host, server.port);
      }
    } catch (actionError) {
      error(actionError instanceof Error ? actionError.message : String(actionError));
    }
    const refreshed = loadRemoteServers().find((item) => item.unit === server.unit);
    if (!refreshed) {
      return;
    }
    server = refreshed;
  }
}

async function runRemoteStorageMenu() {
  await backgroundCheck(__dirname);
  notifyIfUpdateAvailable(__dirname);
  await header("TerminalUtils", t("remoteStorage.subtitle"));

  while (true) {
    const servers = loadRemoteServers();
    panel(t("remoteStorage.title"), [
      kv(t("remoteStorage.available"), String(servers.length)),
      kv(t("remoteStorage.unitDirectory"), userUnitDirectory),
      servers.length === 0 ? t("remoteStorage.emptyHint") : t("remoteStorage.readyHint"),
    ]);
    section(t("remoteStorage.actionsTitle"), t("remoteStorage.actionsDescription"));

    const choices: any[] = servers.map((server, index) => ({
      name: menuItem(server.active ? "🟢" : "⚪", server.name, `${server.host || server.unit} · ${statusLabel(server)}`),
      value: `server:${index}`,
    }));
    choices.push(
      menuSeparator(),
      { name: menuItem("➕", t("remoteStorage.add"), t("remoteStorage.addHint")), value: "add" },
      { name: menuItem("↩", t("common.back")), value: "back" }
    );

    const { selected } = await inquirer.prompt([
      {
        type: "list",
        name: "selected",
        message: t("remoteStorage.prompt"),
        pageSize: 16,
        loop: false,
        choices,
      },
    ]);
    if (selected === "back") {
      return;
    }
    if (selected === "add") {
      try {
        await addRemoteServer();
      } catch (addError) {
        error(addError instanceof Error ? addError.message : String(addError));
      }
      continue;
    }

    const index = Number.parseInt(selected.replace("server:", ""), 10);
    const server = servers[index];
    if (!server) {
      error(t("remoteStorage.invalidSelection"));
      continue;
    }
    await manageRemoteServer(server);
  }
}

export { runRemoteStorageMenu };
