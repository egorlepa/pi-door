import { createHash } from "node:crypto";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const uiV2Dir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const repoRoot = resolve(uiV2Dir, "../..");
const webDir = uiV2Dir;
const distDir = join(repoRoot, "core", "dist-ui");
const assetsDir = join(distDir, "assets");
const iconsDestDir = join(distDir, "icons");
const fontsDestDir = join(assetsDir, "fonts");
const fontFiles = (["onest", "jetbrains-mono"] as const).flatMap((family) =>
  ["latin", "latin-ext", "cyrillic"].map((subset) => ({
    name: `${family}-${subset}-wght-normal.woff2`,
    source: join(repoRoot, "node_modules", "@fontsource-variable", family, "files", `${family}-${subset}-wght-normal.woff2`),
  })));

const hashBytes = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 12);

async function build(): Promise<void> {
  const [jsBundle, cssBundle, rawHtml] = await Promise.all([
    Bun.build({
      entrypoints: [join(uiV2Dir, "browser.ts")],
      target: "browser",
      minify: true,
      splitting: true,
      publicPath: "/assets/",
      naming: { entry: "browser.[ext]", chunk: "chunk-[hash].[ext]" },
      tsconfig: join(uiV2Dir, "tsconfig.json"),
    }),
    Bun.build({
      entrypoints: [join(webDir, "app.css")],
      minify: true,
      // Fonts are copied verbatim below; keep their absolute URLs untouched.
      external: ["/assets/*"],
    }),
    Bun.file(join(webDir, "workspace.html")).text(),
  ]);

  if (!jsBundle.success || jsBundle.outputs.length === 0) {
    throw new Error(jsBundle.logs.map(String).join("\n") || "v2 browser bundle build failed.");
  }
  if (!cssBundle.success || !cssBundle.outputs[0]) {
    throw new Error(cssBundle.logs.map(String).join("\n") || "v2 CSS bundle build failed.");
  }

  // Clean output directory to avoid stale chunk files.
  await rm(distDir, { recursive: true, force: true });
  await mkdir(assetsDir, { recursive: true });
  await mkdir(iconsDestDir, { recursive: true });
  await mkdir(fontsDestDir, { recursive: true });

  const cssBytes = new Uint8Array(await cssBundle.outputs[0].arrayBuffer());
  const cssHash = hashBytes(cssBytes);
  await Bun.write(join(assetsDir, "app.css"), cssBytes);

  let browserJsHash: string | undefined;
  const writtenAssets: string[] = ["assets/app.css"];

  for (const output of jsBundle.outputs) {
    const name = basename(output.path);
    const bytes = new Uint8Array(await output.arrayBuffer());
    await Bun.write(join(assetsDir, name), bytes);
    writtenAssets.push(`assets/${name}`);
    if (output.kind === "entry-point" || name === "browser.js") {
      browserJsHash = hashBytes(bytes);
    }
  }

  if (!browserJsHash) {
    throw new Error("v2 browser build did not emit browser.js entry point.");
  }

  // Rewrite core/ui-v2/workspace.html asset references to door-server's /assets/* paths.
  const cssMarker = `href="/app.css"`;
  const jsMarker = `src="/browser.js"`;
  if (!rawHtml.includes(cssMarker)) {
    throw new Error(`Missing expected stylesheet marker in core/ui-v2/workspace.html: ${cssMarker}`);
  }
  if (!rawHtml.includes(jsMarker)) {
    throw new Error(`Missing expected script marker in core/ui-v2/workspace.html: ${jsMarker}`);
  }

  const indexHtml = rawHtml
    .replace(cssMarker, `href="/assets/app.css?v=${cssHash}"`)
    .replace(jsMarker, `src="/assets/browser.js?v=${browserJsHash}"`);

  await Promise.all([
    Bun.write(join(distDir, "index.html"), indexHtml),
    cp(join(webDir, "manifest.json"), join(distDir, "manifest.json")),
    cp(join(webDir, "sw.js"), join(distDir, "sw.js")),
    cp(join(webDir, "icons"), iconsDestDir, { recursive: true }),
    ...fontFiles.map((font) => cp(font.source, join(fontsDestDir, font.name))),
  ]);

  // Verify every asset path required by door-server/src/assets.rs and routes.rs exists.
  const iconFiles = await readdir(iconsDestDir);
  const requiredFiles = [
    "index.html",
    "manifest.json",
    "sw.js",
    "assets/app.css",
    "assets/browser.js",
    "icons/icon.svg",
    "icons/icon-192.png",
    "icons/icon-512.png",
    "icons/icon-maskable-512.png",
    "icons/badge-96.png",
    ...fontFiles.map((font) => `assets/fonts/${font.name}`),
  ];
  for (const rel of requiredFiles) {
    const exists = await Bun.file(join(distDir, rel)).exists();
    if (!exists) {
      throw new Error(`Expected built asset missing: ${rel}`);
    }
  }

  console.log(
    `Built v2 UI bundle into ${distDir} (${writtenAssets.length} assets, ${iconFiles.length} icons).`,
  );
}

await build();
