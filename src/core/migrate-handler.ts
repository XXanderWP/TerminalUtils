import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import inquirer from "inquirer";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import { DetectApp } from "./utils/path";
import chalk from "chalk";
import { badge, bullets, createSpinner, error, header, info, kv, menuItem, menuSeparator, panel, progressBar, section, spin, success, warn } from "./utils/tui";
import { t } from "./utils/i18n";

const scriptDir = __dirname;
const configDir = path.join(os.homedir(), ".config", "terminalutils");
const configFile = path.join(configDir, "migrate.json");

type ServerProfile = {
  host: string;
  user: string;
  port: number;
  key?: string;
};

type FolderEntry = {
  path: string;
  destinationPath?: string;
  docker: boolean;
};

type MigrateConfig = {
  source?: ServerProfile;
  destination?: ServerProfile;
  folders: FolderEntry[];
  mirror: boolean;
};

type RemoteResult = {
  code: number;
  stdout: string;
  stderr: string;
};

function emptyConfig(): MigrateConfig {
  return { folders: [], mirror: false };
}

function loadConfig(): MigrateConfig {
  if (!fs.existsSync(configFile)) {
    return emptyConfig();
  }

  try {
    const value = JSON.parse(fs.readFileSync(configFile, "utf8"));
    return {
      source: value.source,
      destination: value.destination,
      folders: Array.isArray(value.folders)
        ? value.folders.filter((entry: any) => typeof entry.path === "string").map((entry: any) => ({
          path: entry.path,
          destinationPath: typeof entry.destinationPath === "string" ? entry.destinationPath : undefined,
          docker: entry.docker === true,
        }))
        : [],
      mirror: value.mirror === true,
    };
  } catch {
    warn(t("migrate.readFailed", configFile));
    return emptyConfig();
  }
}

function saveConfig(config: MigrateConfig) {
  fs.mkdirSync(configDir, { recursive: true });
  const tempFile = `${configFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tempFile, configFile);
  if (process.platform !== "win32") {
    fs.chmodSync(configFile, 0o600);
  }
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function sshTarget(server: ServerProfile) {
  const host = server.host.includes(":") && !server.host.startsWith("[")
    ? `[${server.host}]`
    : server.host;
  return `${server.user}@${host}`;
}

function sshArgs(server: ServerProfile, agentForwarding = false) {
  const args = ["-p", String(server.port), "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new"];
  if (server.key) {
    args.push("-i", server.key);
  }
  if (agentForwarding) {
    args.unshift("-A");
  }
  return args;
}

function runRemote(server: ServerProfile, command: string, agentForwarding = false): Promise<RemoteResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [
      ...sshArgs(server, agentForwarding),
      sshTarget(server),
      command,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function remoteCommand(args: string[]) {
  return args.map(shellQuote).join(" ");
}

function validateRemoteFolderPath(value: string) {
  const folderPath = value.trim();
  if (!folderPath.startsWith("/") && folderPath !== "~" && !folderPath.startsWith("~/")) {
    return t("migrate.pathAbsolute");
  }
  if (folderPath.replace(/\/+$/, "") === "") {
    return t("migrate.pathRoot");
  }
  return true;
}

function normalizeRemoteFolderPath(value: string) {
  return value.trim().replace(/\/+$/, "") || "/";
}

async function resolveRemotePath(server: ServerProfile, folderPath: string) {
  if (folderPath !== "~" && !folderPath.startsWith("~/")) {
    return folderPath;
  }

  const home = await runRemote(server, 'printf "%s" "$HOME"');
  if (home.code !== 0 || !home.stdout.trim()) {
    throw new Error(t("migrate.noHome", sshTarget(server)));
  }
  const suffix = folderPath === "~" ? "" : folderPath.slice(2);
  return path.posix.join(home.stdout.trim(), suffix);
}

function onOff(value: boolean) {
  return value ? chalk.green(t("common.on")) : chalk.dim(t("common.off"));
}

function validateHost(value: string) {
  return /^[A-Za-z0-9][A-Za-z0-9.:_%\-]*$/.test(value.trim()) || t("validate.host");
}

function validateUser(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value.trim()) || t("validate.user");
}

function validatePort(value: string) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 || t("validate.port");
}

async function configureServer(config: MigrateConfig, role: "source" | "destination") {
  const current = config[role];
  const label = role === "source" ? t("migrate.source") : t("migrate.destination");
  const answers = await inquirer.prompt([
    {
      type: "input",
      name: "host",
      message: t("migrate.hostPrompt", label),
      default: current?.host || "",
      validate: validateHost,
    },
    {
      type: "input",
      name: "user",
      message: t("common.sshUser"),
      default: current?.user || "",
      validate: validateUser,
    },
    {
      type: "input",
      name: "port",
      message: t("common.sshPort"),
      default: String(current?.port || 22),
      validate: validatePort,
    },
    {
      type: "input",
      name: "key",
      message: t("migrate.keyPrompt"),
      default: current?.key || "",
    },
  ]);

  config[role] = {
    host: answers.host.trim(),
    user: answers.user.trim(),
    port: Number(answers.port),
    key: answers.key.trim() || undefined,
  };
  saveConfig(config);
  success(t("migrate.profileSaved", label));
}

function requireSource(config: MigrateConfig) {
  if (config.source) {
    return config.source;
  }
  throw new Error(t("migrate.needSource"));
}

function requireBothServers(config: MigrateConfig) {
  if (!config.source || !config.destination) {
    throw new Error(t("migrate.needBoth"));
  }
  return { source: config.source, destination: config.destination };
}

async function remoteComposeFile(server: ServerProfile, folderPath: string) {
  const candidates = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];
  const checks = candidates.map((name) => `if [ -f ${shellQuote(`${folderPath}/${name}`)} ]; then printf '%s' ${shellQuote(name)}; exit 0; fi`);
  const result = await runRemote(server, `${checks.join("; ")}; exit 1`);
  return result.code === 0 ? result.stdout.trim() : "";
}

async function addFolder(config: MigrateConfig) {
  let source: ServerProfile;
  try {
    source = requireSource(config);
  } catch (addError: any) {
    error(addError.message);
    return;
  }

  const { folderPath } = await inquirer.prompt([
    {
      type: "input",
      name: "folderPath",
      message: t("migrate.folderPrompt"),
      validate: validateRemoteFolderPath,
    },
  ]);
  const normalizedInputPath = normalizeRemoteFolderPath(folderPath);
  let normalizedPath: string;
  try {
    normalizedPath = await resolveRemotePath(source, normalizedInputPath);
  } catch (pathError: any) {
    error(pathError.message);
    return;
  }
  const exists = await spin(t("migrate.checkingFolder"), () => runRemote(source, `test -d ${shellQuote(normalizedPath)}`));
  if (exists.code !== 0) {
    error(t("migrate.folderMissing", normalizedPath));
    if (exists.stderr.trim()) info(exists.stderr.trim().split(/\r?\n/).slice(-3).join("\n"));
    return;
  }

  const { destinationPath } = await inquirer.prompt([
    {
      type: "input",
      name: "destinationPath",
      message: t("migrate.targetPrompt"),
      default: normalizedPath,
      validate: validateRemoteFolderPath,
    },
  ]);
  const normalizedDestinationPath = normalizeRemoteFolderPath(destinationPath);

  const composeFile = await spin(t("migrate.detectingCompose"), () => remoteComposeFile(source, normalizedPath));
  let docker = false;
  if (composeFile) {
    const answer = await inquirer.prompt([
      {
        type: "confirm",
        name: "docker",
        message: t("migrate.composeConfirm", composeFile),
        default: true,
      },
    ]);
    docker = answer.docker;
  }

  config.folders.push({ path: normalizedPath, destinationPath: normalizedDestinationPath, docker });
  saveConfig(config);
  success(t("migrate.folderAdded", normalizedPath, normalizedDestinationPath));
}

async function removeFolder(config: MigrateConfig) {
  if (config.folders.length === 0) {
    info(t("migrate.noFolders"));
    return;
  }

  const { selected } = await inquirer.prompt([
    {
      type: "list",
      name: "selected",
      message: t("migrate.selectRemove"),
      choices: config.folders.map((folder, index) => ({ name: menuItem("📁", folder.path), value: index })),
    },
  ]);
  const [removed] = config.folders.splice(selected, 1);
  saveConfig(config);
  success(t("migrate.folderRemoved", removed.path));
}

async function toggleFolderDocker(config: MigrateConfig) {
  if (config.folders.length === 0) {
    info(t("migrate.noFolders"));
    return;
  }

  const { selected } = await inquirer.prompt([
    {
      type: "list",
      name: "selected",
      message: t("migrate.toggleDockerPrompt"),
      choices: config.folders.map((folder, index) => ({
        name: menuItem("🐳", `${folder.path} → ${folder.destinationPath || folder.path}`, `Docker ${onOff(folder.docker)}`),
        value: index,
      })),
    },
  ]);
  config.folders[selected].docker = !config.folders[selected].docker;
  saveConfig(config);
  success(t(config.folders[selected].docker ? "migrate.dockerEnabled" : "migrate.dockerDisabled", config.folders[selected].path));
}

async function testConnections(config: MigrateConfig) {
  let servers: { source: ServerProfile; destination: ServerProfile };
  try {
    servers = requireBothServers(config);
  } catch (testError: any) {
    error(testError.message);
    return;
  }

  section(t("migrate.checksTitle"));
  const checks: Array<{ label: string; run: () => Promise<RemoteResult> }> = [
    { label: t("migrate.checkLocalSource"), run: () => runRemote(servers.source, "printf ok") },
    { label: t("migrate.checkLocalDestination"), run: () => runRemote(servers.destination, "printf ok") },
    {
      label: t("migrate.checkAgent"),
      run: () => {
        const args = ["ssh", "-p", String(servers.destination.port), "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new", sshTarget(servers.destination), "printf", "ok"];
        return runRemote(servers.source, remoteCommand(args), true);
      },
    },
    { label: t("migrate.checkRsyncSource"), run: () => runRemote(servers.source, "command -v rsync >/dev/null") },
    { label: t("migrate.checkRsyncDestination"), run: () => runRemote(servers.destination, "command -v rsync >/dev/null") },
  ];

  for (const check of checks) {
    const spinner = createSpinner(check.label);
    try {
      const result = await check.run();
      if (result.code === 0) {
        spinner.succeed(check.label);
      } else {
        spinner.fail(chalk.red(`${check.label}: ${result.stderr.trim().split(/\r?\n/).slice(-1)[0] || t("migrate.exitCode", result.code)}`));
      }
    } catch (checkError: any) {
      spinner.fail(chalk.red(`${check.label}: ${checkError.message}`));
    }
  }
}

function renderProgress(percent: number, detail: string) {
  const bounded = Math.max(0, Math.min(percent, 100));
  process.stdout.write(`\r${progressBar(bounded)} ${chalk.bold(`${String(bounded).padStart(3)}%`)}  ${chalk.dim(detail.slice(0, 36).padEnd(36))}`);
}

async function runRsync(source: ServerProfile, destination: ServerProfile, sourcePath: string, destinationPath: string, mirror: boolean) {
  const remoteShell = [
    "ssh",
    "-p", String(destination.port),
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=8",
    "-o", "StrictHostKeyChecking=accept-new",
  ].join(" ");
  const args = ["rsync", "-az", "--info=progress2", "--human-readable", "--protect-args", "-e", remoteShell];
  if (mirror) args.push("--delete");
  args.push("--", `${sourcePath}/`, `${sshTarget(destination)}:${destinationPath}/`);
  const command = remoteCommand(args);

  return new Promise<number>((resolve, reject) => {
    const child = spawn("ssh", [
      ...sshArgs(source, true),
      sshTarget(source),
      command,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let pending = "";
    let stderr = "";
    let lastDetail = t("migrate.rsyncStarting");
    let latestPercent = 0;

    const consume = (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/[\r\n]+/);
      pending = lines.pop() || "";
      for (const line of lines) {
        const percent = line.match(/(\d{1,3})%/);
        if (percent) {
          latestPercent = Number(percent[1]);
          lastDetail = line.trim().replace(/\s+/g, " ");
          renderProgress(latestPercent, lastDetail);
        }
      }
    };

    child.stdout.setEncoding("utf8").on("data", consume);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      consume(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      process.stdout.write("\n");
      if ((code ?? 1) !== 0 && stderr.trim()) {
        info(stderr.trim().split(/\r?\n/).slice(-6).join("\n"));
      }
      if ((code ?? 1) === 0) {
        renderProgress(100, lastDetail || t("migrate.complete"));
        process.stdout.write("\n");
      }
      resolve(code ?? 1);
    });
  });
}

async function composeAction(server: ServerProfile, folderPath: string, composeFile: string, action: "stop" | "up -d") {
  const command = `cd ${shellQuote(folderPath)} && docker compose -f ${shellQuote(composeFile)} ${action}`;
  return runRemote(server, command);
}

async function transfer(config: MigrateConfig) {
  let servers: { source: ServerProfile; destination: ServerProfile };
  try {
    servers = requireBothServers(config);
  } catch (transferError: any) {
    error(transferError.message);
    return;
  }
  if (config.folders.length === 0) {
    info(t("migrate.addFolderFirst"));
    return;
  }

  panel(`🚚 ${t("migrate.plan")}`, [
    kv(t("migrate.from"), `${sshTarget(servers.source)}:${servers.source.port}`),
    kv(t("migrate.to"), `${sshTarget(servers.destination)}:${servers.destination.port}`),
    kv(t("migrate.folders"), String(config.folders.length)),
    kv(t("migrate.mirror"), config.mirror ? chalk.red(t("migrate.mirrorOnDetail")) : onOff(false)),
  ], { borderColor: config.mirror ? "red" : "cyan" });
  bullets([
    t("migrate.planNote1"),
    t("migrate.planNote2"),
  ]);

  const { proceed } = await inquirer.prompt([
    {
      type: "confirm",
      name: "proceed",
      message: config.mirror
        ? t("migrate.startMirrorConfirm")
        : t("migrate.startConfirm"),
      default: false,
    },
  ]);
  if (!proceed) {
    info(t("migrate.transferCanceled"));
    return;
  }

  let failed: string[] = [];
  for (const [index, folder] of config.folders.entries()) {
    let destinationPath: string;
    try {
      destinationPath = await resolveRemotePath(servers.destination, folder.destinationPath || folder.path);
    } catch (pathError: any) {
      error(t("migrate.resolveFailed", folder.path, pathError.message));
      failed.push(folder.path);
      continue;
    }
    console.log(`\n${badge(`${index + 1}/${config.folders.length}`, "#7aa2f7")} ${chalk.bold(folder.path)} ${chalk.dim("→")} ${destinationPath}`);
    let composeFile = "";

    if (folder.docker) {
      composeFile = await remoteComposeFile(servers.source, folder.path);
      if (!composeFile) {
        error(t("migrate.noCompose", folder.path));
        failed.push(folder.path);
        continue;
      }
      const stopped = await spin(t("migrate.stoppingSource"), () => composeAction(servers.source, folder.path, composeFile, "stop"));
      if (stopped.code !== 0) {
        error(t("migrate.stopFailed", folder.path));
        if (stopped.stderr.trim()) info(stopped.stderr.trim().split(/\r?\n/).slice(-4).join("\n"));
        failed.push(folder.path);
        continue;
      }
      info(t("migrate.sourceStopped"));
    }

    const parentDir = path.posix.dirname(destinationPath);
    const destinationDir = await runRemote(servers.destination, `mkdir -p -- ${shellQuote(parentDir)}`);
    if (destinationDir.code !== 0) {
      error(t("migrate.prepareFailed", folder.path));
      failed.push(folder.path);
      if (folder.docker && composeFile) {
        const resumed = await composeAction(servers.source, folder.path, composeFile, "up -d");
        if (resumed.code !== 0) error(t("migrate.restartFailed", folder.path));
      }
      continue;
    }

    try {
      const result = await runRsync(servers.source, servers.destination, folder.path, destinationPath, config.mirror);
      if (result !== 0) {
        error(t("migrate.rsyncFailed", folder.path, result));
        failed.push(folder.path);
        if (folder.docker && composeFile) {
          const resumed = await composeAction(servers.source, folder.path, composeFile, "up -d");
          if (resumed.code !== 0) error(t("migrate.restartFailed", folder.path));
        }
        continue;
      }
      success(t("migrate.transferred", folder.path));
    } catch (transferError: any) {
      error(t("migrate.transferFailed", folder.path, transferError.message));
      failed.push(folder.path);
      if (folder.docker && composeFile) {
        const resumed = await composeAction(servers.source, folder.path, composeFile, "up -d");
        if (resumed.code !== 0) error(t("migrate.restartFailed", folder.path));
      }
      continue;
    }

    if (folder.docker && composeFile) {
      const started = await spin(t("migrate.startingDestination"), () => composeAction(servers.destination, destinationPath, composeFile, "up -d"));
      if (started.code !== 0) {
        error(t("migrate.destinationStartFailed", folder.path));
        if (started.stderr.trim()) info(started.stderr.trim().split(/\r?\n/).slice(-4).join("\n"));
        failed.push(folder.path);
      } else {
        success(t("migrate.destinationStarted"));
      }
    }
  }

  if (failed.length === 0) {
    success(t("migrate.allTransferred", config.folders.length));
  } else {
    warn(t("migrate.someFailed", failed.length, failed.join(", ")));
  }
}

async function runMigrateMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  await header("TerminalUtils", t("migrate.subtitle"));

  while (true) {
    const config = loadConfig();
    const notConfigured = chalk.dim(t("migrate.notConfigured"));
    panel(t("migrate.setup"), [
      kv(t("migrate.sourceLabel"), config.source ? `${sshTarget(config.source)}:${config.source.port}` : notConfigured),
      kv(t("migrate.destinationLabel"), config.destination ? `${sshTarget(config.destination)}:${config.destination.port}` : notConfigured),
      kv(t("migrate.folders"), String(config.folders.length)),
      kv(t("migrate.mirror"), onOff(config.mirror)),
      kv(t("common.settings"), chalk.dim(configFile)),
    ]);
    section(t("migrate.actions"), t("migrate.actionsDescription"));

    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: t("common.chooseAction"),
        pageSize: 14,
        loop: false,
        choices: [
          menuSeparator(t("migrate.groupServers")),
          { name: menuItem("📤", t("migrate.configureSource"), config.source ? `${sshTarget(config.source)}:${config.source.port}` : t("migrate.notConfigured")), value: "source" },
          { name: menuItem("📥", t("migrate.configureDestination"), config.destination ? `${sshTarget(config.destination)}:${config.destination.port}` : t("migrate.notConfigured")), value: "destination" },
          menuSeparator(t("migrate.groupFolders")),
          { name: menuItem("➕", t("migrate.addFolder"), t("migrate.configuredCount", config.folders.length)), value: "add-folder" },
          { name: menuItem("🗑 ", t("migrate.removeFolder"), t("migrate.configuredCount", config.folders.length)), value: "remove-folder" },
          { name: menuItem("🐳", t("migrate.toggleDocker"), `${config.folders.filter((folder) => folder.docker).length}/${config.folders.length}`), value: "docker" },
          { name: menuItem("🪞", t("migrate.toggleMirror"), `--delete: ${config.mirror ? t("common.on") : t("common.off")}`), value: "mirror" },
          menuSeparator(t("migrate.groupRun")),
          { name: menuItem("🩺", t("migrate.test"), config.source && config.destination ? `${sshTarget(config.source)} → ${sshTarget(config.destination)}` : t("migrate.serversNotConfigured")), value: "test" },
          { name: menuItem("🚀", t("migrate.start"), t("migrate.foldersCount", config.folders.length)), value: "transfer" },
          { name: menuItem("↩ ", t("common.back")), value: "back" },
        ],
      },
    ]);

    if (action === "back") return;
    if (action === "source" || action === "destination") {
      await configureServer(config, action);
    } else if (action === "add-folder") {
      await addFolder(config);
    } else if (action === "remove-folder") {
      await removeFolder(config);
    } else if (action === "docker") {
      await toggleFolderDocker(config);
    } else if (action === "mirror") {
      config.mirror = !config.mirror;
      saveConfig(config);
      if (config.mirror) warn(t("migrate.mirrorEnabled"));
      else success(t("migrate.mirrorDisabled"));
    } else if (action === "test") {
      await testConnections(config);
    } else if (action === "transfer") {
      await transfer(config);
    }
  }
}

if (DetectApp() === "migrate") {
  runMigrateMenu().catch((runError: any) => {
    error(runError.message || String(runError));
    process.exit(1);
  });
}

export { runMigrateMenu };