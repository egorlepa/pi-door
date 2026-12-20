import { readFile, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { getSessionMetadata, listNativeSessions, type SessionMetadata } from "./sessions";
import { isSessionId, type SessionSummary } from "../shared/client";

function saved({ cwd, info }: SessionMetadata): SessionSummary {
  return {
    id: info.id, cwd, sessionFile: info.filePath, title: info.title, status: "saved",
    lifecycle: info.lifecycle,
    ...(info.archiveReason ? { archiveReason: info.archiveReason } : {}),
    ...(info.subagents?.length ? { subagents: info.subagents } : {}),
    createdAt: Date.parse(info.timestamp ?? "") || info.mtimeMs, updatedAt: info.mtimeMs,
  };
}

async function readPrototypeSession(dir: string, id: string): Promise<SessionSummary | undefined> {
  try {
    const { cwd, createdAt, id: recordedId } = JSON.parse(await readFile(join(dir, "session.json"), "utf8"));
    if (recordedId !== id || typeof cwd !== "string" || !isAbsolute(cwd) || !Number.isFinite(createdAt)) return;
    const files = await readdir(dir, { withFileTypes: true });
    const histories = files.filter((entry) => entry.isFile() && entry.name.endsWith(`_${id}.jsonl`));
    if (histories.length === 1) {
      const meta = await getSessionMetadata(join(dir, histories[0].name));
      if (meta?.info.id === id) return saved(meta);
    }
    if (!histories.length) {
      const canonical = await realpath(cwd).catch(() => cwd);
      return { id, cwd: canonical, createdAt, updatedAt: createdAt, title: basename(canonical) || canonical, status: "saved", lifecycle: "archived" };
    }
  } catch { /* Ignore missing or incomplete prototype metadata. */ }
}

export async function listSavedSessions(prototypeDirectory?: string): Promise<Map<string, SessionSummary>> {
  const sessions = new Map<string, SessionSummary>();
  if (prototypeDirectory) {
    const dirs = await readdir(prototypeDirectory, { withFileTypes: true }).catch(() => []);
    const prototype = await Promise.all(dirs.filter((entry) => entry.isDirectory() && isSessionId(entry.name))
      .map((entry) => readPrototypeSession(join(prototypeDirectory, entry.name), entry.name)));
    for (const session of prototype) if (session) sessions.set(session.id, session);
  }
  const native = await listNativeSessions();
  for (const meta of native) if (isSessionId(meta.info.id)) sessions.set(meta.info.id, saved(meta));
  return sessions;
}
