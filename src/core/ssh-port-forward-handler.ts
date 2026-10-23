import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import inquirer from "inquirer";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import { DetectApp } from "./utils/path";
import { error, header, info, kv, panel, section, success, warn } from "./utils/tui";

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
    warn(`Could not read ${configFile}; starting with an empty forward catalog.`);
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
  return /^[A-Za-z0-9][A-Za-z0-9.:_%\-]*$/.test(value.trim()) || "Enter a valid hostname or IP address.";
}

function validateUser(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value.trim()) || "Use a valid SSH username.";
}

function validatePort(value: string) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 || "Port must be between 1 and 65535.";
}

function sshTarget(forward: ForwardProfile) {
  const host = forward.host.includes(":") && !forward.host.startsWith("[")
    ? `[${forward.host}]`
    : forward.host;
  return `${forward.user}@${host}`;
}

function formatForward(forward: ForwardProfile) {
  return `localhost:${forward.localPort} → ${forward.remoteHost}:${forward.remotePort} via ${sshTarget(forward)}`;
}

async function promptForward(includeName: boolean): Promise<ForwardProfile> {
  const questions: any[] = [];
  if (includeName) {
    questions.push({
      type: "input",
      name: "name",
      message: "Profile name:",
      validate: (value: string) => value.trim().length > 0 || "Profile name is required.",
    });
  }
  questions.push(
    {
      type: "input",
      name: "host",
      message: "SSH server host or IP:",
      validate: validateHost,
    },
    {
      type: "input",
      name: "user",
      message: "SSH user:",
      validate: validateUser,
    },
    {
      type: "input",
      name: "sshPort",
      message: "SSH port:",
      default: "22",
      validate: validatePort,
    },
    {
      type: "input",
      name: "localPort",
      message: "Local port to open:",
      validate: validatePort,
    },
    {
      type: "input",
      name: "remoteHost",
      message: "Destination host as seen from the SSH server:",
      default: "127.0.0.1",
      validate: validateHost,
    },
    {
      type: "input",
      name: "remotePort",
      message: "Destination port:",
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
  panel("SSH port forward", [
    kv("Forward", `127.0.0.1:${forward.localPort} → ${forward.remoteHost}:${forward.remotePort}`),
    kv("SSH server", `${sshTarget(forward)}:${forward.sshPort}`),
  ]);
  info("Forward active. Press Ctrl+C to stop it.");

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
        info("Port forward stopped.");
      } else if (code !== 0) {
        warn(`SSH port forward exited with code ${code ?? "unknown"}.`);
      } else {
        info("Port forward stopped.");
      }
      resolve();
    });
  });
}

async function addSavedForward(settings: ForwardSettings) {
  const forward = await promptForward(true);
  if (settings.forwards.some((item) => item.name.toLowerCase() === forward.name.toLowerCase())) {
    error(`A profile named "${forward.name}" already exists.`);
    return;
  }
  settings.forwards.push(forward);
  saveSettings(settings);
  success(`Saved forward "${forward.name}".`);
}

async function selectSavedForward(settings: ForwardSettings, message: string) {
  if (settings.forwards.length === 0) {
    info("No saved forwards. Add a profile or start a temporary forward.");
    return null;
  }

  const { selected } = await inquirer.prompt([
    {
      type: "list",
      name: "selected",
      message,
      choices: settings.forwards.map((forward, index) => ({
        name: `${forward.name}  ·  ${formatForward(forward)}`,
        value: index,
      })),
    },
  ]);
  return settings.forwards[selected] || null;
}

async function removeSavedForward(settings: ForwardSettings) {
  const selected = await selectSavedForward(settings, "Select a forward to remove:");
  if (!selected) return;

  settings.forwards = settings.forwards.filter((forward) => forward !== selected);
  saveSettings(settings);
  success(`Removed forward "${selected.name}".`);
}

async function runSshPortForwardMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  header("TerminalUtils", "SSH port forwarding");

  while (true) {
    const settings = loadSettings();
    panel("Forward catalog", [
      kv("Saved forwards", String(settings.forwards.length)),
      kv("Settings", configFile),
    ]);
    section("Port forwarding", "Start a temporary tunnel or reuse a saved profile");

    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: "Choose an action:",
        choices: [
          { name: "Start temporary forward", value: "temporary" },
          { name: `Start saved forward (${settings.forwards.length})`, value: "start-saved" },
          { name: "Add saved forward", value: "add" },
          { name: `Remove saved forward (${settings.forwards.length})`, value: "remove" },
          { name: "Back", value: "back" },
        ],
      },
    ]);

    if (action === "back") return;
    if (action === "temporary") {
      await startForward(await promptForward(false));
    } else if (action === "start-saved") {
      const selected = await selectSavedForward(settings, "Select a saved forward:");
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