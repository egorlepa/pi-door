import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function findPiNodeModules(): string | undefined {
  const candidates: string[] = [];
  const piBin = Bun.which("pi");
  if (piBin) {
    try {
      let dir = path.dirname(fs.realpathSync(piBin));
      while (true) {
        if (path.basename(dir) === "node_modules") candidates.push(dir);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {}
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "@earendil-works/pi-coding-agent"))) return dir;
  }
  return undefined;
}

const mode = process.argv[2];
if (mode !== "--typecheck" && mode !== "--test") {
  console.error("Usage: bun extensions/tests/run.ts <--typecheck|--test>");
  process.exit(2);
}

const repoRoot = path.resolve(import.meta.dir, "../..");
const piNm = findPiNodeModules();
if (!piNm) {
  console.error("Could not locate @earendil-works/pi-coding-agent via `pi` in PATH.");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-door-ext-"));
const tsconfigPath = path.join(tmpDir, "tsconfig.json");
const baseConfig = path.join(repoRoot, "extensions/tsconfig.json");
const paths: Record<string, string[]> = {
  "@earendil-works/*": [path.join(piNm, "@earendil-works/*")],
  "typebox": [path.join(piNm, "typebox")],
  "typebox/*": [path.join(piNm, "typebox/*")],
};

try {
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify({
      extends: baseConfig,
      compilerOptions: {
        baseUrl: repoRoot,
        paths,
        typeRoots: [path.join(repoRoot, "node_modules/@types")],
      },
      include: [
        path.join(repoRoot, "extensions/*.ts"),
        path.join(repoRoot, "extensions/lib/**/*.ts"),
        path.join(repoRoot, "extensions/tests/**/*.ts"),
      ],
    }, null, 2),
  );

  const cmd = mode === "--typecheck"
    ? [path.join(repoRoot, "node_modules/.bin/tsc"), "-p", tsconfigPath, "--noEmit"]
    : [process.execPath, `--tsconfig-override=${tsconfigPath}`, "test", ...(process.argv.slice(3).length ? process.argv.slice(3) : [path.join(repoRoot, "extensions/tests")])];

  const proc = Bun.spawnSync(cmd, {
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
  process.exit(proc.exitCode ?? 1);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
