import inquirer from "inquirer";
import { runSshServersMenu } from "./ssh-servers-handler";
import { runSshPortForwardMenu } from "./ssh-port-forward-handler";
import { runUploadMenu } from "./upload-handler";
import { runNewVersionMenu } from "./new-version";
import { runPortsMenu } from "./ports-handler";
import { runUnlock } from "./unlock-handler";
import { runMigrateMenu } from "./migrate-handler";
import { runDiskUsage } from "./disk-usage-handler";
import { manageGithubAuth } from "./utils/github-auth";
import { backgroundCheck, interactiveCheck, notifyIfUpdateAvailable } from "./update-check";
import { header, error, panel, bullets, section } from "./utils/tui";
import { DetectApp } from "./utils/path";
import { migrateLegacySecrets } from "./utils/secrets";

const scriptDir = __dirname;

try {
  migrateLegacySecrets(scriptDir);
} catch (migrationError: any) {
  console.error(`TerminalUtils could not secure saved credentials: ${migrationError.message}`);
  process.exit(1);
}

async function runMainMenu() {
  await backgroundCheck(scriptDir);
  notifyIfUpdateAvailable(scriptDir);
  header("TerminalUtils", "Interactive terminal utilities");
  panel("Workspace", [
    "Pick a focused terminal workflow.",
    "Each tool keeps prompts short and shows only the next useful step.",
  ]);

  while (true) {
    section("Main Menu", "Choose the area you want to work in");
    bullets([
      "Updates checks new releases and can apply them in place.",
      "SSH opens saved server connections and maintenance actions.",
      "SSH port forwarding opens local tunnels through a server.",
      "GitHub tools handle auth, PR creation, and merges.",
      "Ports shows occupied sockets and allows terminating related processes.",
      "Unlock finds processes holding a file or folder and terminates them.",
      "Migration transfers folders directly between remote servers.",
      "Disk usage scans directories and supports navigation, rescans, and deletion.",
    ]);

    const { action } = await inquirer.prompt([
      {
        type: "list",
        name: "action",
        message: "What do you want to do?",
        choices: [
          {
            name: "Check for updates  ·  inspect and apply newer release",
            value: "updates",
          },
          {
            name: "Connect to server via SSH  ·  open saved hosts",
            value: "ssh",
          },
          {
            name: "SSH port forward  ·  temporary tunnels and saved profiles",
            value: "ssh-port-forward",
          },
          {
            name: "Create and merge GitHub pull request  ·  repo branch flow",
            value: "upload",
          },
          {
            name: "Occupied ports  ·  inspect sockets and kill processes",
            value: "ports",
          },
          {
            name: "Unlock path  ·  free file or folder from locking processes",
            value: "unlock",
          },
          {
            name: "Server migration  ·  transfer folders between hosts",
            value: "migrate",
          },
          {
            name: "Disk usage  ·  browse directory sizes and remove entries",
            value: "disk-usage",
          },
          {
            name: "GitHub authorization  ·  manage OAuth or token",
            value: "github-auth",
          },
          {
            name: "Update project version  ·  bump and tag release",
            value: "version",
          },
          {
            name: "Exit",
            value: "exit",
          },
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