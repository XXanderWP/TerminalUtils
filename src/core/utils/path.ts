export const DetectApp = () => {
    const args = process.argv.slice(2).map(arg => arg.toLowerCase());
    const isGit = args.includes("git");
    const isSSH = args.includes("ssh");
    const isUpload = args.includes("upload");
    const isNewVersion = args.includes("version");
    const isPorts = args.includes("ports");
    const isUnlock = args.includes("unlock");
    const isMigrate = args.includes("migrate");
    const isDiskUsage = args.includes("disk-usage");
    const isSshPortForward = args.includes("ssh-port-forward");


    if (isGit) {
        return "git";
    }

    if (isSSH) {
        return "ssh";
    }

    if (isUpload) {
        return "upload";
    }

    if (isNewVersion) {
        return "version";
    }

    if (isPorts) {
        return "ports";
    }

    if (isUnlock) {
        return "unlock";
    }

    if (isMigrate) {
        return "migrate";
    }

    if (isDiskUsage) {
        return "disk-usage";
    }

    if (isSshPortForward) {
        return "ssh-port-forward";
    }

    return 'util';
}