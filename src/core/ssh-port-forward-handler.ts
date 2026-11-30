import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import inquirer from "inquirer";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import { DetectApp } from "./utils/path";
import { error, header, info, kv, menuItem, menuSeparator, panel, section, success, warn } from "./utils/tui";
import { t } from "./utils/i18n";

const scriptDir = __dirname;
const configDir = path.join(os.homedir(), ".config", "terminalutils");
const configFile = path.join(configDir, "ssh-port-forwards.json");

type ForwardProfile = {
  name: string;
  host: string;
  user: string;
  sshPort: number;
  localPort: number;
  remoteHost: string;
  remotePort: number;
};

type ForwardSettings = {
  forwards: ForwardProfile[];
};

function loadSettings(): ForwardSettings {
  if (!fs.existsSync(configFile)) {
    return { forwards: [] };
  }

  try {
    const value = JSON.parse(fs.readFileSync(configFile, "utf8"));
    return {
      forwards: Array.isArray(value.forwards)
        ? value.forwards.filter((entry: any) =>
          typeof entry.name === "string" && typeof entry.host === "string" && typeof entry.user === "string" &&
          Number.isInteger(entry.sshPort) && Number.isInteger(entry.localPort) &&
          typeof entry.remoteHost === "string" && Number.isInteger(entry.remotePort)
        )
        : [],
    };
  } catch {
    warn(t("forward.readFailed", configFile));
    return { forwards: [] };
  }
}

function saveSettings(settings: ForwardSettings) {
  fs.mkdirSync(configDir, { recursive: true });
  const tempFile = `${configFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tempFile, configFile);
  if (process.platform !== "win32") {
    fs.chmodSync(configFile, 0o600);
  }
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

function sshTarget(forward: ForwardProfile) {
  const host = forward.host.includes(":") && !forward.host.startsWith("[")
    ? `[${forward.host}]`
    : forward.host;
  return `${forward.user}@${host}`;
}

function formatForward(forward: ForwardProfile) {
  return t("forward.format", forward.localPort, forward.remoteHost, forward.remotePort, sshTarget(forward));
}

async function promptForward(includeName: boolean): Promise<ForwardProfile> {
  const questions: any[] = [];
  if (includeName) {
    questions.push({
      type: "input",
      name: "name",
      message: t("forward.profileName"),
      validate: (value: string) => value.trim().length > 0 || t("forward.profileNameRequired"),
    });
  }
  questions.push(
    {
      type: "input",
      name: "host",
      message: t("forward.sshHost"),
      validate: validateHost,
    },
    {
      type: "input",
      name: "user",
      message: t("common.sshUser"),
      validate: validateUser,
    },
    {
      type: "input",
      name: "sshPort",
      message: t("common.sshPort"),
      default: "22",
      validate: validatePort,
    },
    {
      type: "input",
      name: "localPort",
      message: t("forward.localPort"),
      validate: validatePort,
    },
    {
      type: "input",
      name: "remoteHost",
      message: t("forward.remoteHost"),
      default: "127.0.0.1",
      validate: validateHost,
    },
    {
      type: "input",
      name: "remotePort",
      message: t("forward.remotePort"),
      validate: validatePort,
    },
  );

  const answers = await inquirer.prompt(questions);
  return {
    name: answers.name?.trim() || "",
    host: answers.host.trim(),
    user: answers.user.trim(),
    sshPort: Number(answers.sshPort),
    localPort: Number(answers.localPort),
    remoteHost: answers.remoteHost.trim(),
    remotePort: Number(answers.remotePort),
  };
}

async function startForward(forward: ForwardProfile) {
  panel(`🔀 ${t("forward.panelTitle")}`, [
    kv(t("forward.forward"), `127.0.0.1:${forward.localPort} → ${forward.remoteHost}:${forward.remotePort}`),
    kv(t("forward.sshServer"), `${sshTarget(forward)}:${forward.sshPort}`),
  ], { borderColor: "green" });
  info(t("forward.active"));

  await new Promise<void>((resolve, reject) => {
    const child = spawn("ssh", [
      "-N",
      "-L", `${forward.localPort}:${forward.remoteHost}:${forward.remotePort}`,
      "-p", String(forward.sshPort),
      sshTarget(forward),
    ], { stdio: "inherit" });

    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal === "SIGINT" || signal === "SIGTERM") {
        info(t("forward.stopped"));
      } else if (code !== 0) {
        warn(t("forward.exited", code ?? "?"));
      } else {
        info(t("forward.stopped"));
      }
      resolve();
    });
  });
}

async function addSavedForward(settings: ForwardSettings) {
  const forward = await promptForward(true);
  if (settings.forwards.some((item) => item.name.toLowerCase() === forward.name.toLowerCase())) {
    error(t("forward.exists", forward.name));
    return;
  }
  settings.forwards.push(forward);
  saveSettings(settings);
  success(t("forward.saved", forward.name));
}

async function selectSavedForward(settings: ForwardSettings, message: string) {
  if (settings.forwards.length === 0) {
    info(t("forward.none"));
    return null;
  }

  const { selected } = await inquirer.prompt([
    {
      type: "list",
      name: "selected",
      message,
      choices: settings.forwards.map((forward, index) => ({
        name: menuItem("🔗", forward.name, formatForward(forward)),
        value: index,
      })),
    },
  ]);
  return settings.forwards[selected] || null;
}

async function removeSavedForward(settings: ForwardSettings) {
  const selected = await selectSavedForward(settings, t("forward.selectRemove"));
  if (!selected) return;

  settings.forwards = settings.forwards.filter((forward) => forward !== selected);
  saveSettings(settings);
  success(t("forward.removed", selected.name));
}

async function runSshPortForwardMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  await header("TerminalUtils", t("forward.subtitle"));

  while (true) {
    const settings = loadSettings();
    panel(t("forward.catalog"), [
      kv(t("forward.savedCount"), String(settings.forwards.length)),
      kv(t("common.settings"), configFile),
    ]);
    section(t("forward.sectionTitle"), t("forward.sectionDescription"));

    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: t("common.chooseAction"),
        loop: false,
        choices: [
          { name: menuItem("⚡", t("forward.startTemporary")), value: "temporary" },
          { name: menuItem("▶️ ", t("forward.startSaved"), String(settings.forwards.length)), value: "start-saved" },
          menuSeparator(),
          { name: menuItem("➕", t("forward.add")), value: "add" },
          { name: menuItem("🗑 ", t("forward.remove"), String(settings.forwards.length)), value: "remove" },
          { name: menuItem("↩ ", t("common.back")), value: "back" },
        ],
      },
    ]);

    if (action === "back") return;
    if (action === "temporary") {
      await startForward(await promptForward(false));
    } else if (action === "start-saved") {
      const selected = await selectSavedForward(settings, t("forward.selectStart"));
      if (selected) await startForward(selected);
    } else if (action === "add") {
      await addSavedForward(settings);
    } else if (action === "remove") {
      await removeSavedForward(settings);
    }
  }
}

if (DetectApp() === "ssh-port-forward") {
  runSshPortForwardMenu().catch((runError: any) => {
    error(runError.message || String(runError));
    process.exit(1);
  });
}

export { runSshPortForwardMenu };