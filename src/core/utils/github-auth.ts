import inquirer from "inquirer";
import chalk from "chalk";
import { warn, success, panel, kv, section, bullets, step, spin, menuItem, menuSeparator, badge } from "./tui";
import { t } from "./i18n";
import { deleteSecret, getSecret, setSecret, GITHUB_TOKEN_ACCOUNT } from "./secrets";

const OAUTH_CLIENT_ID = process.env.GITHUB_OAUTH_CLIENT_ID || "Ov23liMczaz46uIHIsZv";
const OAUTH_SCOPE = "repo";

function readStoredAuth() {
  const token = getSecret(GITHUB_TOKEN_ACCOUNT);
  return token ? { token } : null;
}

function writeStoredAuth(token: string) {
  setSecret(GITHUB_TOKEN_ACCOUNT, token);
}

function removeStoredAuth() {
  deleteSecret(GITHUB_TOKEN_ACCOUNT);
}

function getGithubToken() {
  if (process.env.GITHUB_TOKEN) {
    return process.env.GITHUB_TOKEN;
  }

  if (process.env.GH_TOKEN) {
    return process.env.GH_TOKEN;
  }

  const stored = readStoredAuth();
  return stored?.token || "";
}

async function githubApi(endpoint: string, token: string) {
  const response = await fetch(`https://api.github.com${endpoint}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "terminalutils-auth",
    },
  });

  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};

  if (!response.ok) {
    const message = payload?.message || `GitHub API request failed (${response.status})`;
    throw new Error(message);
  }

  return payload;
}

async function validateGithubToken(token: string) {
  return githubApi("/user", token);
}

async function postOAuthForm(url: string, payload: Record<string, string>) {
  const body = new URLSearchParams(payload);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "terminalutils-auth",
    },
    body,
  });

  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const message = parsed?.error_description || parsed?.error || `OAuth request failed (${response.status})`;
    throw new Error(message);
  }

  return parsed;
}

async function requestDeviceCode() {
  return postOAuthForm("https://github.com/login/device/code", {
    client_id: OAUTH_CLIENT_ID,
    scope: OAUTH_SCOPE,
  });
}

async function pollForDeviceToken(deviceCode: string, intervalSeconds: number) {
  let waitSeconds = intervalSeconds;

  while (true) {
    await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));

    const payload = await postOAuthForm("https://github.com/login/oauth/access_token", {
      client_id: OAUTH_CLIENT_ID,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });

    if (payload.access_token) {
      return payload;
    }

    if (payload.error === "authorization_pending") {
      continue;
    }

    if (payload.error === "slow_down") {
      waitSeconds += 5;
      continue;
    }

    if (payload.error === "expired_token") {
      throw new Error(t("auth.expired"));
    }

    if (payload.error === "access_denied") {
      throw new Error(t("auth.denied"));
    }

    throw new Error(payload.error_description || payload.error || t("auth.deviceFailed"));
  }
}

async function startDeviceFlow() {
  const device = await spin(t("auth.requestingCode"), requestDeviceCode);
  panel("🔑 GitHub OAuth", [
    kv(t("auth.open"), chalk.underline(device.verification_uri)),
    kv(t("auth.code"), badge(device.user_code, "#f4b860")),
    kv("Scope", OAUTH_SCOPE),
    kv("Client ID", chalk.dim(OAUTH_CLIENT_ID)),
  ], { borderColor: "cyan" });
  bullets([
    t("auth.device1"),
    t("auth.device2"),
    t("auth.device3"),
  ]);

  const tokenPayload = await spin(
    t("auth.waiting", Number(device.interval || 5)),
    () => pollForDeviceToken(device.device_code, Number(device.interval || 5)),
  );
  const user = await validateGithubToken(tokenPayload.access_token);
  writeStoredAuth(tokenPayload.access_token);
  success(t("auth.authorizedOAuth", user.login));
  return { token: tokenPayload.access_token, user };
}

async function promptForToken() {
  const answers = await inquirer.prompt([
    {
      type: "password",
      name: "token",
      message: t("auth.pasteToken"),
      mask: "*",
      validate: (value) => (value.trim().length > 0 ? true : t("auth.tokenRequired")),
    },
  ]);

  return answers.token.trim();
}

function printTokenHelp() {
  section(t("auth.helpTitle"), t("auth.helpDescription"));
  panel(t("auth.manualFallback"), [
    t("auth.help1", "https://github.com/settings/tokens"),
    t("auth.help2"),
    t("auth.help3"),
    t("auth.help4", `https://github.com/settings/connections/applications/${OAUTH_CLIENT_ID}`),
  ]);
  bullets([
    t("auth.helpOrg"),
    t("auth.helpPat"),
  ]);
  warn(t("auth.keyringNote"));
}

async function ensureGithubAuth() {
  const currentToken = getGithubToken();
  if (currentToken) {
    try {
      const user = await spin(t("auth.validating"), () => validateGithubToken(currentToken));
      panel(t("auth.session"), [
        kv(t("auth.authorizedAs"), chalk.bold(user.login)),
        kv(t("auth.source"), process.env.GITHUB_TOKEN || process.env.GH_TOKEN ? t("auth.sourceEnv") : t("auth.sourceSaved")),
      ], { borderColor: "green" });
      return { token: currentToken, user };
    } catch {
      warn(t("auth.savedInvalid"));
    }
  }

  while (true) {
    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: t("auth.required"),
        choices: [
          { name: menuItem("🌐", t("auth.signIn")), value: "oauth" },
          { name: menuItem("📋", t("auth.pasteSave")), value: "save" },
          { name: menuItem("❔", t("auth.showHelp")), value: "help" },
          { name: menuItem("✖ ", t("common.cancel")), value: "cancel" },
        ],
      },
    ]);

    if (action === "cancel") {
      return null;
    }

    if (action === "help") {
      printTokenHelp();
      continue;
    }

    if (action === "oauth") {
      try {
        return await startDeviceFlow();
      } catch (authError: any) {
        warn(authError.message);
        continue;
      }
    }

    const token = await promptForToken();
    try {
      const user = await spin(t("auth.validating"), () => validateGithubToken(token));
      writeStoredAuth(token);
      success(t("auth.authorized", user.login));
      return { token, user };
    } catch (authError: any) {
      warn(t("auth.validationFailed", authError.message));
    }
  }
}

async function manageGithubAuth() {
  const token = getGithubToken();
  let currentUser = null;

  if (token) {
    try {
      currentUser = await spin(t("auth.validating"), () => validateGithubToken(token));
    } catch {
      warn(t("auth.currentInvalid"));
    }
  }

  panel(`🔑 ${t("auth.state")}`, [
    kv(t("auth.status"), currentUser ? chalk.green(`● ${t("auth.statusAuthorized")}`) : chalk.yellow(`○ ${t("auth.statusNone")}`)),
    kv(t("common.user"), currentUser?.login || "-"),
    kv(t("auth.storage"), readStoredAuth() ? t("auth.storageSaved") : t("auth.storageNone")),
  ], { borderColor: currentUser ? "green" : "yellow" });
  bullets([
    t("auth.tip1"),
    t("auth.tip2"),
  ]);

  const { action } = await inquirer.prompt([
    {
      type: "list",
      name: "action",
      message: t("auth.menuPrompt"),
      choices: [
        { name: menuItem("🌐", t("auth.signIn")), value: "oauth" },
        { name: menuItem("📋", token ? t("auth.replaceToken") : t("auth.addToken")), value: "save" },
        { name: menuItem("❔", t("auth.showHelp")), value: "help" },
        { name: menuItem("🗑 ", t("auth.removeToken")), value: "remove", disabled: !readStoredAuth() },
        menuSeparator(),
        { name: menuItem("↩ ", t("common.back")), value: "back" },
      ],
    },
  ]);

  if (action === "back") {
    return;
  }

  if (action === "help") {
    printTokenHelp();
    return;
  }

  if (action === "oauth") {
    await startDeviceFlow();
    return;
  }

  if (action === "remove") {
    removeStoredAuth();
    success(t("auth.removed"));
    return;
  }

  const newToken = await promptForToken();
  const user = await spin(t("auth.validating"), () => validateGithubToken(newToken));
  writeStoredAuth(newToken);
  success(t("auth.authorized", user.login));
}

export {
  ensureGithubAuth,
  getGithubToken,
  manageGithubAuth,
  validateGithubToken,
};