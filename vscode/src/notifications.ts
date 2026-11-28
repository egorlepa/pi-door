import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod } from "node:fs/promises";
import * as path from "node:path";
import NotifySend from "node-notifier/notifiers/notifysend";

const notifySend = new NotifySend();

async function runHelper(helper: string, args: string[], acceptedExitCodes: number[] = []): Promise<void> {
  if (process.platform !== "win32") {
    try {
      await access(helper, constants.X_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
      await chmod(helper, 0o755);
    }
  }

  await new Promise<void>((resolve, reject) => {
    execFile(helper, args, { windowsHide: true }, (error) => {
      const code = error?.code;
      if (!error || (typeof code === "number" && acceptedExitCodes.includes(code))) resolve();
      else reject(error);
    });
  });
}

export async function sendDesktopNotification(
  title: string,
  message: string,
  extensionPath: string,
  remoteName: string | undefined,
): Promise<void> {
  if (remoteName && remoteName !== "wsl") {
    throw new Error(`Desktop notifications are unavailable from the ${remoteName} extension host.`);
  }

  const vendorDir = path.join(extensionPath, "dist", "notification-vendor");
  if (process.platform === "win32" || remoteName === "wsl") {
    const arch = process.arch === "ia32" ? "x86" : "x64";
    const helper = path.join(vendorDir, "snoreToast", `snoretoast-${arch}.exe`);
    // SnoreToast uses exit codes 1-5 for interaction with a delivered notification.
    return runHelper(helper, ["-t", title, "-m", message, "-silent"], [1, 2, 3, 4, 5]);
  }
  if (process.platform === "darwin") {
    const helper = path.join(vendorDir, "mac.noindex", "terminal-notifier.app", "Contents", "MacOS", "terminal-notifier");
    return runHelper(helper, ["-title", title, "-message", message]);
  }

  return new Promise((resolve, reject) => {
    notifySend.notify({
      title,
      message,
      "app-name": "Pi Door",
    }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
