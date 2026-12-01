import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import inquirer from "inquirer";
import { backgroundCheck, notifyIfUpdateAvailable } from "./update-check";
import { ensureGithubAuth } from "./utils/github-auth";
import { loadRepoOptions, saveRepoOptions } from "./utils/repos";
import { header, info, success, error, panel, kv, section, step, bullets, spin, menuItem, badge } from "./utils/tui";
import { t } from "./utils/i18n";
import { DetectApp } from "./utils/path";

const scriptDir = __dirname;

function runGit(args: string[]) {
  const output = execSync(`git ${args.join(" ")}`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return output.trim();
}

function getGitRemoteUrl() {
  try {
    return runGit(["config", "--get", "remote.origin.url"]);
  } catch {
    return "";
  }
}

function parseRemoteToSlug(url: string) {
  if (!url) {
    return undefined;
  }

  const trimmed = url.trim();
  if (trimmed.startsWith("git@")) {
    const parts = trimmed.split(":");
    if (parts.length > 1) {
      return parts[1].replace(/\.git$/, "");
    }
    return undefined;
  }

  const marker = "github.com/";
  if (trimmed.includes(marker)) {
    return trimmed.split(marker)[1].replace(/\.git$/, "");
  }

  return undefined;
}

function formatRepo(item: { name?: string; repo: string; pairs?: { head: string; base: string }[] }) {
  const name = item.name || item.repo;
  const firstPair = Array.isArray(item.pairs) && item.pairs[0] ? item.pairs[0] : null;
  const pairPart = firstPair ? `${firstPair.head} → ${firstPair.base}` : t("upload.noPairs");
  return menuItem("📦", name, `${pairPart}  [${item.repo}]`);
}

async function githubApi(method: string, endpoint: string, token: string, body?: any) {
  const response = await fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "terminalutils-upload-handler",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};

  if (!response.ok) {
    const message = payload?.message || `GitHub API request failed (${response.status})`;
    const apiError = new Error(message) as any;
    apiError.status = response.status;
    apiError.documentationUrl = payload?.documentation_url || "";
    throw apiError;
  }

  return payload;
}

function isOAuthAppRestrictionError(err: any) {
  const combined = `${err?.message || ""} ${err?.documentationUrl || ""}`.toLowerCase();
  return (
    combined.includes("oauth app access restrictions") ||
    combined.includes("restricting-access-to-your-organization-s-data")
  );
}

function showOAuthRestrictionGuidance(repoSlug: string, userLogin: string) {
  const org = repoSlug.split("/")[0] || "organization";
  panel(
    t("upload.oauthBlocked"),
    [
      kv(t("upload.organization"), org),
      kv(t("common.user"), userLogin || t("common.unknown")),
      t("upload.oauthBlockedLine"),
    ],
    { borderColor: "yellow" }
  );
  section(t("upload.howToFix"), t("upload.pickOne"));
  bullets([
    t("upload.fix1"),
    t("upload.fix2"),
    t("upload.fix3"),
  ]);
}

function inferPairsFromRemoteBranches() {
  try {
    const raw = runGit(["ls-remote", "--heads", "origin"]);
    const branches = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes("refs/heads/")) {
        continue;
      }
      branches.push(line.split("refs/heads/")[1]);
    }

    const unique = [...new Set(branches)];
    const commonBases = ["main", "master", "develop", "beta", "staging", "release"];
    const pairs = [];

    for (const head of unique) {
      for (const base of commonBases) {
        if (head !== base && unique.includes(base)) {
          pairs.push({ head, base });
        }
      }
      if (pairs.length >= 30) {
        break;
      }
    }

    if (pairs.length > 0) {
      return pairs;
    }
  } catch {
    // Fallback below.
  }

  return [
    { head: "develop", base: "main" },
    { head: "beta", base: "main" },
    { head: "develop", base: "beta" },
  ];
}

async function maybeAddDetectedRepo(repoOptions: { name?: string; repo: string; pairs?: { head: string; base: string }[] }[], remoteSlug?: string) {
  if (!remoteSlug) {
    return repoOptions;
  }

  const exists = repoOptions.some((item) => item.repo === remoteSlug);
  if (exists) {
    return repoOptions;
  }

  const { addRepo } = await inquirer.prompt([
    {
      type: "confirm",
      name: "addRepo",
      message: t("upload.addDetected", remoteSlug),
      default: false,
    },
  ]);

  if (!addRepo) {
    return repoOptions;
  }

  const newEntry = {
    name: remoteSlug.split("/").slice(-1)[0],
    repo: remoteSlug,
    pairs: inferPairsFromRemoteBranches(),
  };

  const next = [...repoOptions, newEntry];
  saveRepoOptions(next, scriptDir);
  success(t("upload.addedRepo", remoteSlug));
  return next;
}

async function selectRepo(repoOptions: { name?: string; repo: string; pairs?: { head: string; base: string }[] }[], detectedSlug?: string) {
  const map = new Map();
  for (const item of repoOptions) {
    map.set(formatRepo(item), item);
  }

  if (detectedSlug) {
    const detected = repoOptions.find((item) => item.repo === detectedSlug);
    if (detected) {
      const { useDetected } = await inquirer.prompt([
        {
          type: "confirm",
          name: "useDetected",
          message: t("upload.useDetected", detected.repo),
          default: true,
        },
      ]);
      if (useDetected) {
        return detected;
      }
    }
  }

  const cancel = menuItem("✖ ", t("common.cancel"));
  const { repoKey } = await inquirer.prompt([
    {
      type: "list",
      name: "repoKey",
      message: t("upload.selectRepo"),
      choices: [...map.keys(), cancel],
    },
  ]);

  if (repoKey === cancel) {
    return null;
  }

  return map.get(repoKey) || null;
}

async function selectPair(selectedRepo: { name?: string; repo: string; pairs?: { head: string; base: string }[] }) {
  const pairs = Array.isArray(selectedRepo.pairs) ? selectedRepo.pairs : [];
  if (pairs.length === 0) {
    error(t("upload.noPairsConfigured"));
    return null;
  }

  const choices = pairs.map((pair) => ({
    name: menuItem("🔀", `${pair.head} → ${pair.base}`),
    value: pair,
  }));
  choices.push({ name: menuItem("✖ ", t("common.cancel")), value: null as any });

  const { pair } = await inquirer.prompt([
    {
      type: "list",
      name: "pair",
      message: t("upload.selectPair", selectedRepo.repo),
      choices,
    },
  ]);

  return pair;
}

async function ensurePullRequest(repoSlug: string, pair: { head: string; base: string }, token: string) {
  const [owner] = repoSlug.split("/");
  const headQuery = encodeURIComponent(`${owner}:${pair.head}`);
  const baseQuery = encodeURIComponent(pair.base);

  const list = await githubApi(
    "GET",
    `/repos/${repoSlug}/pulls?state=open&head=${headQuery}&base=${baseQuery}`,
    token
  );

  if (Array.isArray(list) && list.length > 0) {
    return list[0];
  }

  return githubApi("POST", `/repos/${repoSlug}/pulls`, token, {
    title: `Merge ${pair.head} into ${pair.base}`,
    body: `Automatic pull request: ${pair.head} -> ${pair.base}`,
    head: pair.head,
    base: pair.base,
  });
}

async function mergePullRequest(repoSlug: string, prNumber: number, token: string) {
  return githubApi("PUT", `/repos/${repoSlug}/pulls/${prNumber}/merge`, token, {
    merge_method: "merge",
    commit_title: `Merge PR #${prNumber}`,
  });
}

async function runUploadMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  await header("TerminalUtils", t("upload.subtitle"));
  panel(t("upload.flow"), [
    `${badge("1", "#6dd3ce")} ${t("upload.flow1")}`,
    `${badge("2", "#6dd3ce")} ${t("upload.flow2")}`,
    `${badge("3", "#6dd3ce")} ${t("upload.flow3")}`,
  ], { borderColor: "yellow" });

  const auth = await ensureGithubAuth();
  if (!auth?.token) {
    info(t("upload.authCanceled"));
    return;
  }
  const token = auth.token;
  panel(t("upload.session"), [kv(t("upload.githubUser"), auth.user?.login || t("common.unknown"))]);

  const remoteUrl = getGitRemoteUrl();
  const remoteSlug = parseRemoteToSlug(remoteUrl);
  section(t("upload.repoContext"), t("upload.repoContextDescription"));
  panel(t("upload.detectedRemote"), [
    kv("Origin", remoteUrl || t("common.notFound")),
    kv(t("upload.repoSlug"), remoteSlug || t("upload.notDetected")),
  ]);

  let repoOptions = loadRepoOptions(scriptDir);
  repoOptions = await maybeAddDetectedRepo(repoOptions, remoteSlug);

  if (repoOptions.length === 0) {
    throw new Error(t("upload.noRepos"));
  }

  const selectedRepo = await selectRepo(repoOptions, remoteSlug);
  if (!selectedRepo) {
    info(t("common.canceled"));
    return;
  }
  panel(t("upload.selectedRepo"), [
    kv(t("common.name"), selectedRepo.name || selectedRepo.repo),
    kv("Slug", selectedRepo.repo),
    kv(t("upload.pairs"), String(selectedRepo.pairs?.length || 0)),
  ]);

  const pair = await selectPair(selectedRepo);
  if (!pair) {
    info(t("common.canceled"));
    return;
  }
  section(t("upload.plan"), t("upload.planDescription"));
  bullets([
    t("upload.headBranch", pair.head),
    t("upload.baseBranch", pair.base),
    t("upload.reusePr"),
  ]);

  const { mergeAfter } = await inquirer.prompt([
    {
      type: "list",
      name: "mergeAfter",
      message: t("upload.selectAction"),
      choices: [
        { name: menuItem("📝", t("upload.actionCreate")), value: false },
        { name: menuItem("🔀", t("upload.actionCreateMerge")), value: true },
      ],
    },
  ]);

  let pr: any;
  try {
    step(t("upload.stepCreate"), `${selectedRepo.repo}  ${pair.head} → ${pair.base}`);
    pr = await spin(t("upload.creating"), () => ensurePullRequest(selectedRepo.repo, pair, token));
    success(t("upload.prReady", pr.number));

    if (mergeAfter) {
      step(t("upload.stepMerge"), `#${pr.number}`);
      await spin(t("upload.merging", pr.number), () => mergePullRequest(selectedRepo.repo, pr.number, token));
    }
  } catch (runError) {
    if (isOAuthAppRestrictionError(runError)) {
      showOAuthRestrictionGuidance(selectedRepo.repo, auth.user?.login);
      return;
    }
    throw runError;
  }

  if (mergeAfter) {
    success(t("upload.merged"));
  }
  panel(t("upload.links"), [
    kv(t("upload.linkRepo"), `https://github.com/${selectedRepo.repo}`),
    kv("Pull Request", `https://github.com/${selectedRepo.repo}/pull/${pr.number}`),
    kv("Actions", `https://github.com/${selectedRepo.repo}/actions`),
  ], { borderColor: "green" });
}

if (DetectApp() === "upload") {
  runUploadMenu().catch((runError) => {
    error(runError.message);
    process.exit(1);
  });
}

export {
  runUploadMenu,
};
