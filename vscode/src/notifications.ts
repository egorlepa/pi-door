import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, copyFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import NotifySend from "node-notifier/notifiers/notifysend";

const notifySend = new NotifySend();
const execFileAsync = promisify(execFile);

async function getWslIconPath(icon: string): Promise<string> {
  // Windows reads toast images from its own filesystem. Keep the icon in its temp directory.
  const encoding = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)";
  const { stdout: windowsTemp } = await execFileAsync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command", `${encoding}; [IO.Path]::GetTempPath()`,
  ], { timeout: 5000 });
  const { stdout: wslTemp } = await execFileAsync("wslpath", ["-u", windowsTemp.trimEnd()], { timeout: 2000 });
  const filename = "pi-door-notification-v1.png";
  try {
    await copyFile(icon, path.join(wslTemp.trimEnd(), filename), constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return path.win32.join(windowsTemp.trimEnd(), filename);
}

async function linuxSupportsNotificationSound(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("gdbus", [
      "call", "--session", "--dest", "org.freedesktop.Notifications",
      "--object-path", "/org/freedesktop/Notifications",
      "--method", "org.freedesktop.Notifications.GetCapabilities",
    ], { timeout: 1000 });
    return stdout.includes("'sound'");
  } catch {
    return false;
  }
}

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
  onMediaError: (asset: "icon" | "sound", error: unknown) => void,
): Promise<void> {
  if (remoteName && remoteName !== "wsl") {
    throw new Error(`Desktop notifications are unavailable from the ${remoteName} extension host.`);
  }

  const icon = path.join(extensionPath, "media", "pi-icon.png");
  const vendorDir = path.join(extensionPath, "dist", "notification-vendor");
  if (process.platform === "win32" || remoteName === "wsl") {
    const args = ["-t", title, "-m", message];
    try {
      const windowsIcon = process.platform === "win32" ? icon : await getWslIconPath(icon);
      args.push("-p", windowsIcon);
    } catch (error) {
      onMediaError("icon", error);
    }
    const arch = process.arch === "ia32" ? "x86" : "x64";
    const helper = path.join(vendorDir, "snoreToast", `snoretoast-${arch}.exe`);
    // SnoreToast uses exit codes 1-5 for interaction with a delivered notification.
    return runHelper(helper, args, [1, 2, 3, 4, 5]);
  }
  if (process.platform === "darwin") {
    const helper = path.join(vendorDir, "mac.noindex", "terminal-notifier.app", "Contents", "MacOS", "terminal-notifier");
    return runHelper(helper, ["-title", title, "-message", message, "-contentImage", icon, "-sound", "default"]);
  }

  const daemonPlaysSound = await linuxSupportsNotificationSound();
  await new Promise<void>((resolve, reject) => {
    notifySend.notify({
      title,
      message,
      icon,
      "app-name": "Pi Door",
      hint: daemonPlaysSound ? "string:sound-name:complete" : "boolean:suppress-sound:true",
    }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });

  if (!daemonPlaysSound) {
    execFile("canberra-gtk-play", ["--id=complete"], { timeout: 5000 }, (error) => {
      if (error) onMediaError("sound", error);
    });
  }
}
