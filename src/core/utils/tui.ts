import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import boxen from "boxen";
import ora from "ora";
import logSymbols from "log-symbols";
import inquirer from "inquirer";

const palette = {
  accent: "#6dd3ce",
  accent2: "#7aa2f7",
  warm: "#f4b860",
  muted: "#5f7a8a",
  label: "#9fb3c8",
};

const accent = chalk.hex(palette.accent);
const muted = chalk.hex(palette.muted);
const animate = Boolean(process.stdout.isTTY) && !process.env.CI;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function hexToRgb(hex: string) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function gradient(text: string, from = palette.accent, to = palette.accent2) {
  const start = hexToRgb(from);
  const end = hexToRgb(to);
  const chars = [...text];
  return chars
    .map((char, index) => {
      const ratio = chars.length > 1 ? index / (chars.length - 1) : 0;
      const [r, g, b] = start.map((channel, i) => Math.round(channel + (end[i] - channel) * ratio));
      return chalk.rgb(r, g, b)(char);
    })
    .join("");
}

function lineWidth() {
  return Math.min(process.stdout.columns || 60, 60);
}

function readVersion() {
  try {
    return fs.readFileSync(path.join(__dirname, "VERSION"), "utf8").trim();
  } catch {
    return "";
  }
}

function divider() {
  console.log(gradient("─".repeat(lineWidth()), palette.muted, palette.accent));
}

async function header(title: string, subtitle = "") {
  const version = readVersion();
  const icon = [
    gradient("╭─────╮"),
    `${gradient("│")} ${chalk.bold.hex(palette.warm)(">_")}  ${gradient("│", palette.accent2, palette.accent2)}`,
    gradient("╰─────╯"),
  ];
  const titleText = chalk.bold(gradient(title)) + (version ? muted(`  v${version}`) : "");
  const lines = [
    `${icon[0]}`,
    `${icon[1]}  ${titleText}`,
    `${icon[2]}  ${subtitle ? chalk.dim(subtitle) : ""}`,
  ];

  console.log("");
  if (!animate) {
    console.log(lines.join("\n"));
    console.log("");
    return;
  }

  // Short reveal: the title is typed out next to the logo, then the subtitle slides in.
  console.log(lines[0]);
  const plainTitle = [...title];
  for (let i = 1; i <= plainTitle.length; i += 1) {
    process.stdout.write(`\r${icon[1]}  ${chalk.bold(gradient(plainTitle.slice(0, i).join("")))}`);
    await sleep(12);
  }
  process.stdout.write(`\r${lines[1]}\n`);
  await sleep(60);
  console.log(lines[2]);
  console.log("");
}

function section(title: string, description = "") {
  const line = `${accent("◆")} ${chalk.bold.white(title)}${description ? chalk.dim(`  ${description}`) : ""}`;
  console.log(`\n${line}`);
  divider();
}

function panel(title: string, lines: string[] = [], options: { margin?: { top: number; bottom: number }; borderColor?: string; borderStyle?: "round" | "single" | "double" } = {}) {
  const borderColor = options.borderColor || palette.muted;
  console.log(
    boxen(lines.filter(Boolean).join("\n") || chalk.dim("—"), {
      title: chalk.bold(title),
      titleAlignment: "left",
      padding: { top: 0, right: 1, bottom: 0, left: 1 },
      margin: options.margin || { top: 0, bottom: 1 },
      borderColor,
      borderStyle: options.borderStyle || "round",
    })
  );
}

function kv(label: string, value: string) {
  const width = 16;
  const dots = label.length < width ? ` ${"·".repeat(width - label.length - 1)}` : "";
  return `${chalk.hex(palette.label)(label)}${muted(dots)} ${value}`;
}

function bullets(items: string[] = []) {
  for (const item of items) {
    console.log(` ${accent("▸")} ${item}`);
  }
}

function step(label: string, detail = "") {
  console.log(`${chalk.hex(palette.warm)("➜")} ${chalk.bold(label)}${detail ? chalk.dim(`  ${detail}`) : ""}`);
}

function info(message: string) {
  console.log(`${logSymbols.info} ${chalk.cyan(message)}`);
}

function warn(message: string) {
  console.log(`${logSymbols.warning} ${chalk.yellow(message)}`);
}

function success(message: string) {
  console.log(`${logSymbols.success} ${chalk.green(message)}`);
}

function error(message: string) {
  console.error(`${logSymbols.error} ${chalk.red(message)}`);
}

function badge(text: string, color: string) {
  return chalk.bgHex(color).black.bold(` ${text} `);
}

function menuItem(icon: string, title: string, hint = "") {
  return `${icon}  ${chalk.bold(title)}${hint ? chalk.dim(`  ·  ${hint}`) : ""}`;
}

function menuSeparator(label = "") {
  return new inquirer.Separator(muted(label ? `── ${label} ──` : "──────"));
}

function progressBar(percent: number, width = 28) {
  const bounded = Math.max(0, Math.min(percent, 100));
  const filled = Math.round((bounded / 100) * width);
  return (filled ? gradient("█".repeat(filled)) : "") + muted("░".repeat(width - filled));
}

function createSpinner(text: string) {
  return ora({ text, color: "cyan", spinner: "dots", isEnabled: animate }).start();
}

// Runs a task behind a spinner; sync tasks show a static frame because they block the event loop.
async function spin<T>(text: string, task: () => T | Promise<T>, doneText?: string): Promise<T> {
  const spinner = createSpinner(text);
  try {
    const result = await task();
    if (doneText) {
      spinner.succeed(doneText);
    } else {
      spinner.stop();
    }
    return result;
  } catch (taskError) {
    spinner.fail();
    throw taskError;
  }
}

export {
  badge,
  bullets,
  createSpinner,
  divider,
  error,
  gradient,
  header,
  info,
  kv,
  menuItem,
  menuSeparator,
  palette,
  panel,
  progressBar,
  section,
  spin,
  step,
  success,
  warn,
};
