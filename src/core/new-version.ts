import fs from "node:fs";
import { spawnSync } from "node:child_process";
import inquirer from "inquirer";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import chalk from "chalk";
import { header, info, success, error, panel, kv, section, bullets, step, menuItem, menuSeparator } from "./utils/tui";
import { t } from "./utils/i18n";
import { DetectApp } from "./utils/path";

const scriptDir = __dirname;

function commandExists(command: string) {
  const check = spawnSync(command, ["--version"], {
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  return check.status === 0;
}

function runCommand(command: string, args: string[], options: { capture?: boolean } = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    shell: process.platform === "win32",
  });

  if ((result.error as any)?.code === "ENOENT") {
    throw new Error(t("common.notInPath", command));
  }

  if (result.status !== 0) {
    const stderr = result.stderr || `${command} ${args.join(" ")} failed.`;
    throw new Error(stderr.trim());
  }

  return result.stdout || "";
}

function ensureGitReady() {
  if (!commandExists("git")) {
    throw new Error(t("common.notInPath", "git"));
  }

  const status = runCommand("git", ["status", "--porcelain"], { capture: true }).trim();
  if (status.length > 0) {
    throw new Error(t("version.dirtyTree"));
  }
}

function bumpSemver(version: string, bumpType: "patch" | "minor" | "major") {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    throw new Error(t("version.invalidSemver", version));
  }

  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);

  if (bumpType === "patch") {
    return `${major}.${minor}.${patch + 1}`;
  }

  if (bumpType === "minor") {
    return `${major}.${minor + 1}.0`;
  }

  if (bumpType === "major") {
    return `${major + 1}.0.0`;
  }

  throw new Error(`Unsupported bump type: ${bumpType}`);
}

function gitCommitAndTag(version: string, filesToAdd: string[]) {
  runCommand("git", ["add", ...filesToAdd]);
  runCommand("git", ["commit", "-m", `v${version}`]);
  runCommand("git", ["tag", `v${version}`]);
  success(t("version.tagged", version));
}

function updatePyprojectVersion(newVersion: string) {
  const pyprojectPath = "pyproject.toml";
  const content = fs.readFileSync(pyprojectPath, "utf8");

  let updated = content.replace(
    /(^\[project\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
    `$1${newVersion}$2`
  );

  if (updated === content) {
    updated = content.replace(
      /(^\[tool\.poetry\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
      `$1${newVersion}$2`
    );
  }

  if (updated === content) {
    throw new Error(t("version.updateFailed", "pyproject.toml"));
  }

  fs.writeFileSync(pyprojectPath, updated, "utf8");
}

function readPyprojectVersion() {
  const content = fs.readFileSync("pyproject.toml", "utf8");
  const projectMatch = content.match(/\[project\][\s\S]*?^version\s*=\s*"([^"]+)"/m);
  if (projectMatch?.[1]) {
    return projectMatch[1];
  }

  const poetryMatch = content.match(/\[tool\.poetry\][\s\S]*?^version\s*=\s*"([^"]+)"/m);
  if (poetryMatch?.[1]) {
    return poetryMatch[1];
  }

  throw new Error(t("version.notFound", "pyproject.toml"));
}

function runPythonProjectBump(bumpType: "patch" | "minor" | "major") {
  ensureGitReady();
  const current = readPyprojectVersion();
  const next = bumpSemver(current, bumpType);
  info(t("version.current", current));
  info(t("version.next", next));

  updatePyprojectVersion(next);
  gitCommitAndTag(next, ["pyproject.toml"]);
}

function runVersionFileBump(bumpType: "patch" | "minor" | "major") {
  ensureGitReady();
  const current = fs.readFileSync("VERSION", "utf8").trim();
  const next = bumpSemver(current, bumpType);
  info(t("version.current", current));
  info(t("version.next", next));

  fs.writeFileSync("VERSION", `${next}\n`, "utf8");
  gitCommitAndTag(next, ["VERSION"]);
}

// Matches `version = "..."` inside [package] or [workspace.package] without crossing into the next section.
const cargoVersionRe = /(^\[(?:workspace\.)?package\](?:(?!^\[)[\s\S])*?^version\s*=\s*")([^"]+)(")/m;

function runCargoVersionBump(bumpType: "patch" | "minor" | "major") {
  ensureGitReady();
  const content = fs.readFileSync("Cargo.toml", "utf8");
  const current = content.match(cargoVersionRe)?.[2];
  if (!current) {
    throw new Error(t("version.notFound", "Cargo.toml"));
  }
  const next = bumpSemver(current, bumpType);
  info(t("version.current", current));
  info(t("version.next", next));

  fs.writeFileSync("Cargo.toml", content.replace(cargoVersionRe, `$1${next}$3`), "utf8");

  const files = ["Cargo.toml"];
  if (fs.existsSync("Cargo.lock")) {
    if (!commandExists("cargo")) {
      throw new Error(t("version.cargoMissing"));
    }
    runCommand("cargo", ["update", "--workspace"]);
    files.push("Cargo.lock");
  }
  gitCommitAndTag(next, files);
}

function runNpmVersionBump(bumpType: "patch" | "minor" | "major") {
  if (!commandExists("npm")) {
    throw new Error(t("common.notInPath", "npm"));
  }

  runCommand("npm", ["version", bumpType]);
}

async function runNewVersionMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  await header("TerminalUtils", t("version.subtitle"));
  panel(t("version.flow"), [
    t("version.flow1"),
    t("version.flow2"),
    t("version.flow3"),
  ]);

  const hasPackageJson = fs.existsSync("package.json");
  const hasPyproject = fs.existsSync("pyproject.toml");
  const hasCargo = fs.existsSync("Cargo.toml");
  const hasVersionFile = fs.existsSync("VERSION");

  if (!hasPackageJson && !hasPyproject && !hasCargo && !hasVersionFile) {
    throw new Error(t("version.noManifests"));
  }

  section(t("version.detected"), t("version.detectedDescription"));
  const status = (present: boolean) => present ? chalk.green(`✔ ${t("version.available")}`) : chalk.dim(`· ${t("version.missing")}`);
  console.log([
    kv("package.json", status(hasPackageJson)),
    kv("pyproject.toml", status(hasPyproject)),
    kv("Cargo.toml", status(hasCargo)),
    kv("VERSION", status(hasVersionFile)),
  ].map((line) => `  ${line}`).join("\n"));

  const projectChoices = [];
  if (hasPackageJson) {
    projectChoices.push({ name: menuItem("🟩", "Node.js", "package.json"), value: "npm" });
  }
  if (hasPyproject) {
    projectChoices.push({ name: menuItem("🐍", "Python", "pyproject.toml"), value: "python" });
  }
  if (hasCargo) {
    projectChoices.push({ name: menuItem("🦀", "Rust", "Cargo.toml"), value: "cargo" });
  }
  if (hasVersionFile) {
    projectChoices.push({ name: menuItem("📄", t("version.plainFile"), "VERSION"), value: "version_file" });
  }
  projectChoices.push({ name: menuItem("↩ ", t("common.exit")), value: "exit" });

  let projectType = projectChoices[0].value;
  if (projectChoices.length > 2) {
    const projectAnswer = await inquirer.prompt([
      {
        type: "list",
        name: "projectType",
        message: t("version.selectProject"),
        choices: projectChoices,
      },
    ]);
    projectType = projectAnswer.projectType;
  }

  if (projectType === "exit") {
    info(t("common.exiting"));
    return;
  }

  const bumpAnswer = await inquirer.prompt([
    {
      type: "list",
      name: "bumpType",
      message: t("version.selectBump"),
      choices: [
        { name: menuItem("🩹", "Patch", `0.0.X  ·  ${t("version.patchHint")}`), value: "patch" },
        { name: menuItem("✨", "Minor", `0.X.0  ·  ${t("version.minorHint")}`), value: "minor" },
        { name: menuItem("💥", "Major", `X.0.0  ·  ${t("version.majorHint")}`), value: "major" },
        menuSeparator(),
        { name: menuItem("↩ ", t("common.exit")), value: "exit" },
      ],
    },
  ]);

  if (bumpAnswer.bumpType === "exit") {
    info(t("common.exiting"));
    return;
  }

  panel(t("version.selectedChange"), [
    kv(t("version.project"), projectType),
    kv(t("version.bump"), bumpAnswer.bumpType),
  ]);

  if (projectType === "npm") {
    step(t("version.stepNpm"), bumpAnswer.bumpType);
    runNpmVersionBump(bumpAnswer.bumpType);
    success(t("version.npmDone"));
    return;
  }

  if (projectType === "python") {
    step(t("version.stepUpdate", "pyproject.toml"), bumpAnswer.bumpType);
    runPythonProjectBump(bumpAnswer.bumpType);
    return;
  }

  if (projectType === "cargo") {
    step(t("version.stepUpdate", "Cargo.toml"), bumpAnswer.bumpType);
    runCargoVersionBump(bumpAnswer.bumpType);
    return;
  }

  step(t("version.stepUpdate", "VERSION"), bumpAnswer.bumpType);
  runVersionFileBump(bumpAnswer.bumpType);
}

if (DetectApp() === "version") {
  runNewVersionMenu().catch((runError) => {
    error(runError.message);
    process.exit(1);
  });
}

export {
  runNewVersionMenu,
};
