import { spawnSync } from "node:child_process";
import inquirer from "inquirer";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import { DetectApp } from "./utils/path";
import chalk from "chalk";
import { error, header, info, kv, menuItem, menuSeparator, panel, section, spin, success, warn } from "./utils/tui";
import { t } from "./utils/i18n";

const scriptDir = __dirname;

type PortProcess = {
  protocol: "tcp" | "udp";
  state: string;
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  pid: number | null;
  processName: string;
};

type PortFilters = {
  query: string;
  protocol: "all" | "tcp" | "udp";
};

function runCapture(command: string, args: string[]) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if ((result.error as any)?.code === "ENOENT") {
    return null;
  }

  if (result.status !== 0) {
    return null;
  }

  return result.stdout || "";
}

function parseEndpointPort(endpoint: string) {
  const normalized = endpoint.trim();
  if (!normalized) {
    return { host: "", port: NaN };
  }

  const bracketMatch = normalized.match(/^\[(.+)\]:(\d+)$/);
  if (bracketMatch) {
    return {
      host: bracketMatch[1],
      port: Number.parseInt(bracketMatch[2], 10),
    };
  }

  const tailPortMatch = normalized.match(/^(.*):(\d+)$/);
  if (tailPortMatch) {
    return {
      host: tailPortMatch[1],
      port: Number.parseInt(tailPortMatch[2], 10),
    };
  }

  return { host: normalized, port: NaN };
}

function parseSsOutput(raw: string) {
  const entries: PortProcess[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const match = trimmed.match(/^(tcp|udp)\S*\s+(\S+)\s+\S+\s+\S+\s+(\S+)\s+(\S+)(?:\s+(.+))?$/i);
    if (!match) {
      continue;
    }

    const proto = match[1].toLowerCase().startsWith("tcp") ? "tcp" : "udp";
    const state = match[2].toUpperCase();
    const local = parseEndpointPort(match[3]);
    const remote = parseEndpointPort(match[4]);
    const users = match[5] || "";

    if (!Number.isFinite(local.port)) {
      continue;
    }

    const pidMatch = users.match(/pid=(\d+)/);
    const procMatch = users.match(/\("([^"]+)"/);
    entries.push({
      protocol: proto,
      state,
      localAddress: local.host || "*",
      localPort: local.port,
      remoteAddress: remote.host || "*",
      pid: pidMatch ? Number.parseInt(pidMatch[1], 10) : null,
      processName: procMatch?.[1] || "unknown",
    });
  }

  return entries;
}

function parseLsofOutput(raw: string) {
  const entries: PortProcess[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("COMMAND")) {
      continue;
    }

    const columns = trimmed.split(/\s+/);
    if (columns.length < 9) {
      continue;
    }

    const processName = columns[0];
    const pid = Number.parseInt(columns[1], 10);
    const protocolRaw = columns[7]?.toLowerCase() || "";
    const protocol: "tcp" | "udp" = protocolRaw.includes("udp") ? "udp" : "tcp";
    const endpointColumn = columns.slice(8).join(" ");
    const endpoint = endpointColumn.split("->")[0].trim();
    const local = parseEndpointPort(endpoint);
    if (!Number.isFinite(local.port)) {
      continue;
    }

    const stateMatch = endpointColumn.match(/\(([^)]+)\)/);
    entries.push({
      protocol,
      state: stateMatch?.[1]?.toUpperCase() || "UNKNOWN",
      localAddress: local.host || "*",
      localPort: local.port,
      remoteAddress: "*",
      pid: Number.isFinite(pid) ? pid : null,
      processName,
    });
  }

  return entries;
}

function getOccupiedPorts() {
  if (process.platform === "linux") {
    const ssRaw = runCapture("ss", ["-H", "-lntup"]);
    if (ssRaw) {
      const parsed = parseSsOutput(ssRaw);
      if (parsed.length > 0) {
        return parsed;
      }
    }
  }

  const lsofRaw = runCapture("lsof", ["-nP", "-i", "-sTCP:LISTEN"]);
  if (lsofRaw) {
    const parsed = parseLsofOutput(lsofRaw);
    if (parsed.length > 0) {
      return parsed;
    }
  }

  return [];
}

function applyFilters(entries: PortProcess[], filters: PortFilters) {
  const query = filters.query.trim().toLowerCase();

  return entries.filter((item) => {
    if (filters.protocol !== "all" && item.protocol !== filters.protocol) {
      return false;
    }

    if (!query) {
      return true;
    }

    const haystack = [
      item.protocol,
      item.state,
      String(item.localPort),
      item.localAddress,
      item.processName,
      item.pid ? String(item.pid) : "",
    ]
      .join(" ")
      .toLowerCase();

    return haystack.includes(query);
  });
}

function sortEntries(entries: PortProcess[]) {
  return [...entries].sort((a, b) => {
    if (a.localPort !== b.localPort) {
      return a.localPort - b.localPort;
    }
    if (a.protocol !== b.protocol) {
      return a.protocol.localeCompare(b.protocol);
    }
    return (a.pid || 0) - (b.pid || 0);
  });
}

function killByPid(pid: number, force: boolean) {
  if (process.platform === "win32") {
    const args = ["/PID", String(pid), "/T"];
    if (force) {
      args.push("/F");
    }
    const result = spawnSync("taskkill", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.status !== 0) {
      throw new Error((result.stderr || "taskkill failed").trim());
    }
    return;
  }

  process.kill(pid, force ? "SIGKILL" : "SIGTERM");
}

async function maybeKillProcess(entry: PortProcess) {
  if (!entry.pid) {
    warn(t("ports.noPid"));
    return;
  }

  const { proceed } = await inquirer.prompt([
    {
      type: "confirm",
      name: "proceed",
      message: t("ports.killConfirm", entry.pid, entry.processName),
      default: false,
    },
  ]);

  if (!proceed) {
    info(t("common.killCanceled"));
    return;
  }

  const { force } = await inquirer.prompt([
    {
      type: "confirm",
      name: "force",
      message: t("ports.forceConfirm"),
      default: false,
    },
  ]);

  try {
    killByPid(entry.pid, force);
    success(t("ports.killed", entry.pid));
  } catch (killError: any) {
    error(killError?.message || t("common.killFailed"));
  }
}

function formatPortRow(entry: PortProcess) {
  const pid = entry.pid ? String(entry.pid) : "-";
  const protocol = entry.protocol === "tcp" ? chalk.cyan("TCP") : chalk.magenta("UDP");
  const state = entry.state === "LISTEN" ? chalk.green(entry.state) : chalk.yellow(entry.state);
  return `${protocol} ${chalk.bold(`:${String(entry.localPort).padEnd(5, " ")}`)} ${entry.processName.padEnd(18, " ")} ${chalk.dim(`pid ${pid.padEnd(7, " ")}`)} ${state}`;
}

async function inspectPortEntry(entry: PortProcess) {
  panel(`🔌 ${t("ports.details")}`, [
    kv(t("ports.protocol"), entry.protocol.toUpperCase()),
    kv(t("ports.local"), chalk.bold(`${entry.localAddress}:${entry.localPort}`)),
    kv(t("ports.remote"), entry.remoteAddress),
    kv(t("ports.state"), entry.state),
    kv(t("ports.process"), entry.processName),
    kv("PID", entry.pid ? String(entry.pid) : t("common.unknown")),
  ], { borderColor: "cyan" });

  const { action } = await inquirer.prompt([
    {
      type: "list",
      name: "action",
      message: t("ports.action"),
      choices: [
        { name: menuItem("💀", t("ports.kill")), value: "kill" },
        { name: menuItem("↩ ", t("common.back")), value: "back" },
      ],
    },
  ]);

  if (action === "kill") {
    await maybeKillProcess(entry);
  }
}

async function runPortsMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  await header("TerminalUtils", t("ports.subtitle"));
  panel(t("ports.title"), [
    t("ports.intro1"),
    t("ports.intro2"),
    chalk.dim(t("ports.intro3")),
  ], { borderColor: "yellow" });

  const filters: PortFilters = {
    query: "",
    protocol: "all",
  };

  while (true) {
    const allEntries = sortEntries(await spin(t("ports.scanning"), getOccupiedPorts));
    const filtered = applyFilters(allEntries, filters);

    section(t("ports.currentView"), t("ports.currentViewDescription"));
    console.log(`  ${[
      kv(t("ports.total"), chalk.bold(String(allEntries.length))),
      kv(t("ports.visible"), chalk.bold(String(filtered.length))),
      kv(t("ports.protocolFilter"), filters.protocol.toUpperCase()),
      kv(t("ports.searchFilter"), filters.query ? chalk.yellow(filters.query) : chalk.dim(t("common.none"))),
    ].join("\n  ")}`);

    const portChoices = filtered.slice(0, 40).map((entry, index) => ({
      name: formatPortRow(entry),
      value: `entry:${index}`,
    }));

    const choices: any[] = [
      ...portChoices,
      menuSeparator(),
      { name: menuItem("🔄", t("ports.refresh")), value: "refresh" },
      { name: menuItem("🔍", t("ports.setFilter")), value: "set-filter" },
      { name: menuItem("🧹", t("ports.clearFilter")), value: "clear-filter" },
      { name: menuItem("🧭", t("ports.setProtocol")), value: "set-protocol" },
      { name: menuItem("↩ ", t("common.back")), value: "back" },
    ];

    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: t("ports.prompt"),
        loop: false,
        pageSize: 18,
        choices,
      },
    ]);

    if (action === "back") {
      return;
    }

    if (action === "refresh") {
      continue;
    }

    if (action === "set-filter") {
      const { query } = await inquirer.prompt([
        {
          type: "input",
          name: "query",
          message: t("ports.filterPrompt"),
          default: filters.query,
        },
      ]);
      filters.query = query.trim();
      continue;
    }

    if (action === "clear-filter") {
      filters.query = "";
      continue;
    }

    if (action === "set-protocol") {
      const { protocol } = await inquirer.prompt([
        {
          type: "list",
          name: "protocol",
          message: t("ports.protocolPrompt"),
          choices: [
            { name: t("common.all"), value: "all" },
            { name: "TCP", value: "tcp" },
            { name: "UDP", value: "udp" },
          ],
          default: filters.protocol,
        },
      ]);
      filters.protocol = protocol;
      continue;
    }

    const index = Number.parseInt(action.replace("entry:", ""), 10);
    const selected = filtered[index];
    if (!selected) {
      warn(t("ports.entryGone"));
      continue;
    }

    await inspectPortEntry(selected);
  }
}

if (DetectApp() === "ports") {
  runPortsMenu().catch((runError) => {
    error(runError.message);
    process.exit(1);
  });
}

export {
  runPortsMenu,
};