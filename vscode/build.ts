import * as fs from "node:fs";
import * as path from "node:path";

const root = import.meta.dir;
const distDir = path.join(root, "dist");
const isWatch = process.argv.includes("--watch");

function copyNotificationHelpers(): void {
  const notifierDir = path.join(root, "node_modules", "node-notifier");
  const target = path.join(distDir, "notification-vendor");
  fs.mkdirSync(target, { recursive: true });
  for (const asset of ["mac.noindex", "snoreToast", "terminal-notifier-LICENSE"]) {
    fs.cpSync(path.join(notifierDir, "vendor", asset), path.join(target, asset), { recursive: true });
  }
  fs.copyFileSync(path.join(notifierDir, "LICENSE"), path.join(target, "LICENSE"));

  // WSL needs execute permission on the Windows helpers.
  for (const arch of ["x86", "x64"]) {
    fs.chmodSync(path.join(target, "snoreToast", `snoretoast-${arch}.exe`), 0o755);
  }
}

async function buildAll(): Promise<boolean> {
  try {
    fs.mkdirSync(distDir, { recursive: true });

    const results = await Promise.allSettled([
      Bun.build({
        entrypoints: [path.join(root, "src/extension.ts")],
        outdir: distDir,
        naming: "extension.js",
        target: "node",
        format: "cjs",
        external: ["vscode"],
        sourcemap: "external",
        minify: false,
      }),
      ...[["chat.ts", "webview.js"], ["sidebar.ts", "sidebar.js"]].map(([entry, naming]) => Bun.build({
        entrypoints: [path.join(root, "src/webview", entry)],
        outdir: distDir,
        naming,
        target: "browser",
        format: "iife",
        sourcemap: "inline",
        minify: false,
      })),
    ]);

    let ok = true;
    for (const result of results) {
      if (result.status === "rejected") {
        ok = false;
        console.error(result.reason);
        continue;
      }
      const res = result.value;
      if (!res.success) {
        ok = false;
        for (const log of res.logs) {
          console.error(log);
        }
      }
    }

    if (ok) {
      const themeCss = fs.readFileSync(path.join(root, "src/webview/theme.css"), "utf8");
      fs.writeFileSync(
        path.join(distDir, "webview.css"),
        `${themeCss}
${fs.readFileSync(path.join(root, "../ui/styles.css"), "utf8")}`,
      );
      fs.writeFileSync(
        path.join(distDir, "session-list.css"),
        `${themeCss}
${fs.readFileSync(path.join(root, "../ui/session-list.css"), "utf8")}`,
      );
      copyNotificationHelpers();
      console.log(`[pi-door-vscode] built at ${new Date().toLocaleTimeString()}`);
    }
    return ok;
  } catch (error) {
    console.error(error);
    return false;
  }
}

if (isWatch) {
  let building = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const rebuild = async () => {
    if (building) {
      pending = true;
      return;
    }
    building = true;
    do {
      pending = false;
      await buildAll();
    } while (pending);
    building = false;
  };
  for (const dir of [path.join(root, "src"), path.join(root, "../ui"), path.join(root, "../shared")]) {
    fs.watch(dir, { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => { void rebuild(); }, 100);
    });
  }
  console.log("[pi-door-vscode] watching src/, ../ui/, ../shared/...");
  await rebuild();
} else if (!await buildAll()) {
  process.exitCode = 1;
}
