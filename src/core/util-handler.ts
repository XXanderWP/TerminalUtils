import inquirer from "inquirer";
import { runSshServersMenu } from "./ssh-servers-handler";
import { runRemoteStorageMenu } from "./remote-storage-handler";
import { runSshPortForwardMenu } from "./ssh-port-forward-handler";
import { runUploadMenu } from "./upload-handler";
import { runNewVersionMenu } from "./new-version";
import { runPortsMenu } from "./ports-handler";
import { runUnlock } from "./unlock-handler";
import { runMigrateMenu } from "./migrate-handler";
import { runDiskUsage } from "./disk-usage-handler";
import { manageGithubAuth } from "./utils/github-auth";
import { backgroundCheck, interactiveCheck, notifyIfUpdateAvailable } from "./update-check";
import { header, error, panel, section, menuItem, menuSeparator } from "./utils/tui";
import { DetectApp } from "./utils/path";
import { migrateLegacySecrets } from "./utils/secrets";
import { t } from "./utils/i18n";

const scriptDir = __dirname;

try {
  migrateLegacySecrets(scriptDir);
} catch (migrationError: any) {
  console.error(t("main.secretsMigrationFailed", migrationError.message));
  process.exit(1);
}

async function runMainMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  await header("TerminalUtils", t("main.subtitle"));
  panel(t("main.workspace"), [
    t("main.workspaceLine1"),
    t("main.workspaceLine2"),
  ]);

  while (true) {
    section(t("main.menuTitle"), t("main.menuDescription"));

    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: t("main.prompt"),
        pageSize: 16,
        loop: false,
        choices: [
          menuSeparator(t("main.groupServers")),
          { name: menuItem("🖥 ", t("main.ssh"), t("main.sshHint")), value: "ssh" },
          ...(process.platform === "linux"
            ? [{ name: menuItem("💽", t("main.remoteStorage"), t("main.remoteStorageHint")), value: "remote-storage" }]
            : []),
          { name: menuItem("🔀", t("main.portForward"), t("main.portForwardHint")), value: "ssh-port-forward" },
          { name: menuItem("🚚", t("main.migrate"), t("main.migrateHint")), value: "migrate" },
          menuSeparator(t("main.groupSystem")),
          { name: menuItem("🔌", t("main.ports"), t("main.portsHint")), value: "ports" },
          { name: menuItem("🔓", t("main.unlock"), t("main.unlockHint")), value: "unlock" },
          { name: menuItem("💾", t("main.diskUsage"), t("main.diskUsageHint")), value: "disk-usage" },
          menuSeparator(t("main.groupGithub")),
          { name: menuItem("🚀", t("main.upload"), t("main.uploadHint")), value: "upload" },
          { name: menuItem("🔑", t("main.githubAuth"), t("main.githubAuthHint")), value: "github-auth" },
          { name: menuItem("🏷 ", t("main.version"), t("main.versionHint")), value: "version" },
          menuSeparator(t("main.groupApp")),
          { name: menuItem("⬆️ ", t("main.updates"), t("main.updatesHint")), value: "updates" },
          { name: menuItem("👋", t("common.exit")), value: "exit" },
        ],
      },
    ]);

    if (action === "exit") {
      return;
    }

    if (action === "updates") {
      await interactiveCheck(scriptDir);
      continue;
    }

    if (action === "ssh") {
      await runSshServersMenu();
      continue;
    }

    if (action === "remote-storage") {
      await runRemoteStorageMenu();
      continue;
    }

    if (action === "ssh-port-forward") {
      await runSshPortForwardMenu();
      continue;
    }

    if (action === "upload") {
      await runUploadMenu();
      continue;
    }

    if (action === "ports") {
      await runPortsMenu();
      continue;
    }

    if (action === "unlock") {
      await runUnlock();
      continue;
    }

    if (action === "migrate") {
      await runMigrateMenu();
      continue;
    }

    if (action === "disk-usage") {
      await runDiskUsage();
      continue;
    }

    if (action === "github-auth") {
      await manageGithubAuth();
      continue;
    }

    if (action === "version") {
      await runNewVersionMenu();
    }
  }
}

if (DetectApp() === "util") {
  runMainMenu().catch((runError) => {
    error(runError.message);
    process.exit(1);
  });
}
