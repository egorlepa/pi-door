import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface FileStamp {
  filePath: string;
  exists: boolean;
  ino: number;
  mtimeMs: number;
  size: number;
}

interface CachedJson {
  stamp: FileStamp;
  data?: Record<string, unknown>;
}

const jsonCache = new Map<string, CachedJson>();

export function getAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), ".pi", "agent");
}

export function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export const isFsRoot = (dir: string): boolean => path.parse(dir).root === dir;

export function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function statFile(filePath: string): FileStamp {
  try {
    const st = fs.statSync(filePath);
    if (st.isFile()) return { filePath, exists: true, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
  } catch { /* missing */ }
  return { filePath, exists: false, ino: 0, mtimeMs: 0, size: 0 };
}

export const sameStamp = (a: FileStamp, b: FileStamp): boolean =>
  a.filePath === b.filePath && a.exists === b.exists && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;

export function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch (err) {
    console.warn(`Ignoring malformed ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return undefined;
}

export function readCachedJsonObject(filePath: string): CachedJson {
  const stamp = statFile(filePath);
  const cached = jsonCache.get(filePath);
  if (cached && sameStamp(cached.stamp, stamp)) return cached;
  const entry: CachedJson = { stamp, data: stamp.exists ? readJsonObject(filePath) : undefined };
  lruSet(jsonCache, filePath, entry, 64);
  return entry;
}

export function extractEnabledModelPatterns(settings: Record<string, unknown> | undefined): string[] | null {
  const raw = settings?.enabledModels;
  if (!Array.isArray(raw)) return null;
  const patterns = raw.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  return patterns.length > 0 ? patterns : null;
}

export const readEnabledModelPatterns = (): string[] | null =>
  extractEnabledModelPatterns(readCachedJsonObject(path.join(getAgentDir(), "settings.json")).data);

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  }));
  return results;
}
