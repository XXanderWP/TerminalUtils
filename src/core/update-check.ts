import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import inquirer from "inquirer";
import { info, warn, success, error, panel, spin, kv, createSpinner } from "./utils/tui";
import { t } from "./utils/i18n";

const OWNER = "XXanderWP";
const REPO = "TerminalUtils";
const CACHE_NAME = ".update_cache.json";
const FLAG_NAME = ".update_available.json";

function getLocalVersion(scriptDir = __dirname) {
  const packagePath = path.join(scriptDir, "VERSION");
  if (!fs.existsSync(packagePath)) {
    return null;
  }

  try {
    const version = fs.readFileSync(packagePath, "utf8").trim();
    return version || null;
  } catch {
    return null;
  }
}

function parseVersion(version: string | null) {
  if (!version) {
    return [];
  }

  return version
    .replace(/^[vV]/, "")
    .split(".")
    .map((segment) => Number.parseInt(segment, 10))
    .filter((n) => Number.isFinite(n));
}

function compareVersions(a: string | null, b: string | null) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const max = Math.max(left.length, right.length);

  for (let i = 0; i < max; i += 1) {
    const lv = left[i] || 0;
    const rv = right[i] || 0;
    if (lv > rv) {
      return 1;
    }
    if (lv < rv) {
      return -1;
    }
  }

  return 0;
}

async function fetchLatestRelease(owner = OWNER, repo = REPO) {
  const url = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  const response = await fetch(url, {
    headers: {
      "User-Agent": "terminalutils-update-check",
      Accept: "application/vnd.github+json",
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch release: ${response.status}`);
  }

  const data = await response.json();
  const mainZipAsset = Array.isArray(data.assets)
    ? data.assets.find((asset: any) => asset?.name === "main.zip")
    : null;

  if (!mainZipAsset?.browser_download_url) {
    throw new Error("Release asset main.zip not found.");
  }

  return {
    tag: data.tag_name,
    zipballUrl: mainZipAsset.browser_download_url,
  };
}

function resolveInstallDir(scriptDir = __dirname) {
  const directMain = path.join(scriptDir, "main.js");
  if (fs.existsSync(directMain)) {
    return scriptDir;
  }

  const parentDir = path.dirname(scriptDir);
  const parentMain = path.join(parentDir, "main.js");
  if (path.basename(scriptDir) === "core" && fs.existsSync(parentMain)) {
    return parentDir;
  }

  return scriptDir;
}

function readCache(scriptDir = __dirname) {
  const cachePath = path.join(scriptDir, CACHE_NAME);
  if (!fs.existsSync(cachePath)) {
    return {};
  }

  try {
    return JSON.parse(fs.readFileSync(cachePath, "utf8"));
  } catch {
    return {};
  }
}

function writeCache(cache: Record<string, any>, scriptDir = __dirname) {
  const cachePath = path.join(scriptDir, CACHE_NAME);
  fs.writeFileSync(cachePath, JSON.stringify(cache), "utf8");
}

function writeFlag(latest: string, local: string, scriptDir = __dirname) {
  const flagPath = path.join(scriptDir, FLAG_NAME);
  fs.writeFileSync(
    flagPath,
    JSON.stringify({ latest, local, timestamp: Date.now() / 1000 }),
    "utf8"
  );
}

function readFlag(scriptDir = __dirname) {
  const flagPath = path.join(scriptDir, FLAG_NAME);
  if (!fs.existsSync(flagPath)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(flagPath, "utf8"));
  } catch {
    return null;
  }
}

function removeFlag(scriptDir = __dirname) {
  const flagPath = path.join(scriptDir, FLAG_NAME);
  if (fs.existsSync(flagPath)) {
    fs.rmSync(flagPath, { force: true });
  }
}

function notifyIfUpdateAvailable(scriptDir = __dirname) {
  const installDir = resolveInstallDir(scriptDir);
  const flag = readFlag(installDir);
  if (flag?.latest) {
    panel(`⬆️  ${t("update.availableTitle")}`, [
      kv(t("update.latest"), flag.latest),
      kv(t("update.local"), flag.local || "?"),
      t("update.howTo"),
    ], { borderColor: "yellow" });
  }
}

function copyRecursive(src: string, dest: string) {
  if (!fs.existsSync(src)) {
    return;
  }

  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === ".git" || entry === ".github") {
        continue;
      }
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }

  const skip = ["install.sh", "install.ps1", "install.psh"];
  if (skip.includes(path.basename(src))) {
    return;
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

async function downloadFile(url: string, outPath: string) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "terminalutils-update-check",
      Accept: "application/vnd.github+json",
    },
  });

  if (!response.ok) {
    throw new Error(`Download failed: ${response.status}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  fs.writeFileSync(outPath, Buffer.from(arrayBuffer));
}

async function downloadAndApplyUpdate(
  zipUrl: string,
  expectedVersion: string,
  destDir = __dirname
) {
  if (!zipUrl) {
    error(t("update.noZip"));
    return false;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terminalutils-update-"));
  const zipPath = path.join(tmpRoot, "release.zip");
  const extractPath = path.join(tmpRoot, "extract");

  try {
    await spin(t("update.downloading"), () => downloadFile(zipUrl, zipPath), t("update.downloaded"));

    await spin(t("update.extracting"), () => new AdmZip(zipPath).extractAllTo(extractPath, true), t("update.extracted"));

    let top = extractPath;
    if (!fs.existsSync(path.join(top, "VERSION"))) {
      const entries = fs
        .readdirSync(extractPath)
        .map((name) => path.join(extractPath, name))
        .filter((entry) => fs.statSync(entry).isDirectory());
      top = entries.find((entry) => fs.existsSync(path.join(entry, "VERSION"))) || "";
    }

    if (!top) {
      throw new Error(t("update.noVersionFile"));
    }

    const packageVersion = getLocalVersion(top);
    if (!packageVersion || compareVersions(packageVersion, expectedVersion) !== 0) {
      throw new Error(t("update.versionMismatch", expectedVersion));
    }

    for (const name of fs.readdirSync(top)) {
      copyRecursive(path.join(top, name), path.join(destDir, name));
    }

    if (process.platform !== "win32") {
      const entrypoints = new Set([
        "util",
        "upload",
        "new-version",
        "ssh-servers",
        "ports",
        "unlock",
        "migrate",
      ]);

      for (const name of fs.readdirSync(destDir)) {
        const scriptFile = [".sh", ".js", ".ps1"].some((extension) => name.endsWith(extension));
        if (!scriptFile && !entrypoints.has(name)) {
          continue;
        }

        const filePath = path.join(destDir, name);
        if (fs.statSync(filePath).isFile()) {
          fs.chmodSync(filePath, 0o755);
        }
      }
    }

    success(t("update.applied"));
    return true;
  } catch (updateError: any) {
    error(t("update.failed", updateError.message));
    return false;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function resolveLatest(scriptDir = __dirname) {
  const cache = readCache(scriptDir);
  const now = Date.now() / 1000;
  const lastChecked = Number(cache.last_checked || 0);
  if (now - lastChecked < 300 && cache.latest_tag && cache.latest_zip) {
    return {
      tag: cache.latest_tag,
      zipballUrl: cache.latest_zip,
    };
  }

  const latest = await fetchLatestRelease();
  writeCache(
    {
      last_checked: now,
      latest_tag: latest.tag,
      latest_zip: latest.zipballUrl,
    },
    scriptDir
  );
  return latest;
}

async function backgroundCheck(scriptDir = __dirname) {
  const spinner = createSpinner(t("update.checking"));
  try {
    const installDir = resolveInstallDir(scriptDir);
    const latest = await resolveLatest(installDir);
    const localVersion = getLocalVersion(installDir);

    if (!localVersion || !latest?.tag) {
      return;
    }

    if (compareVersions(latest.tag, localVersion) > 0) {
      writeFlag(latest.tag, localVersion, installDir);
    } else {
      removeFlag(installDir);
    }
  } catch {
    // Silent in background mode.
  } finally {
    spinner.stop();
  }
}

async function interactiveCheck(scriptDir = __dirname) {
  try {
    const installDir = resolveInstallDir(scriptDir);
    const latest = await spin(t("update.checking"), () => resolveLatest(installDir));
    const localVersion = getLocalVersion(installDir);

    if (!localVersion) {
      warn(t("update.noLocalVersion"));
      return;
    }

    if (!latest?.tag) {
      warn(t("update.noReleases"));
      return;
    }

    const cmp = compareVersions(latest.tag, localVersion);
    if (cmp > 0) {
      warn(t("update.available", latest.tag, localVersion));
      writeFlag(latest.tag, localVersion, installDir);
      const { applyNow } = await inquirer.prompt([
        {
          type: "confirm",
          name: "applyNow",
          message: t("update.applyConfirm", latest.tag),
          default: false,
        },
      ]);

      if (!applyNow) {
        info(t("update.skipped"));
        return;
      }

      const updated = await downloadAndApplyUpdate(
        latest.zipballUrl,
        latest.tag,
        installDir
      );
      if (updated) {
        removeFlag(installDir);
      }
      return;
    }

    if (cmp === 0) {
      success(t("update.upToDate", localVersion));
      removeFlag(installDir);
      return;
    }

    info(t("update.localNewer", localVersion, latest.tag));
    removeFlag(installDir);
  } catch (checkError: any) {
    error(t("update.checkFailed", checkError.message));
  }
}

export {
  backgroundCheck,
  interactiveCheck,
  notifyIfUpdateAvailable,
  compareVersions,
  getLocalVersion,
};
