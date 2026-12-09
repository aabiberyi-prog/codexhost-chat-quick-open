import { readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SAFE_THREAD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const HIT_CACHE_TTL_MS = 60_000;
const TRANSIENT_MISS_TTL_MS = 5_000;
const MAX_CACHE_ENTRIES = 256;
const IO_TIMEOUT_MS = 450;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(
      (value) => ({ timedOut: false, value }),
      (error) => ({ timedOut: false, error }),
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

async function findCodexStateDbs(codexHome) {
  const res = await withTimeout(readdir(codexHome, { withFileTypes: true }), IO_TIMEOUT_MS);
  if (res.timedOut || res.error || !Array.isArray(res.value)) return [];
  return res.value
    .filter((entry) => entry.isFile() && /^state(?:_\d+)?\.sqlite$/u.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => {
      const numA = Number(a.match(/\d+/u)?.[0] ?? 0);
      const numB = Number(b.match(/\d+/u)?.[0] ?? 0);
      return numB - numA;
    })
    .slice(0, 2)
    .map((name) => path.join(codexHome, name));
}

async function queryCodexSqliteCwd(dbPath, threadId) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
    try {
      const stmt = db.prepare("SELECT cwd FROM threads WHERE id = ? LIMIT 1");
      const row = stmt.get(threadId);
      return {
        ok: true,
        cwd: typeof row?.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null,
      };
    } finally {
      db.close();
    }
  } catch {
    return { ok: false, cwd: null };
  }
}

/**
 * Strictly read-only threadId -> cwd resolver for Codex Desktop.
 * Checks CodexHost's mapping-store first (external harnesses like Claude Code / Antigravity),
 * then falls back to read-only SQLite lookup in $CODEX_HOME/state_*.sqlite (native Codex threads).
 * Never reads credentials or writes to Codex/CodexHost state.
 */
export function createThreadCwdResolver(options = {}) {
  const hostDataDir =
    options.hostDataDir ||
    (options.extensionDataDir ? path.resolve(options.extensionDataDir, "..", "..") : null);
  const codexHome =
    options.codexHome ||
    (process.env.CODEX_HOME && path.isAbsolute(process.env.CODEX_HOME)
      ? process.env.CODEX_HOME
      : path.join(os.homedir(), ".codex"));
  const cache = new Map();
  let cachedDbPaths = null;
  let cachedDbCheckedAt = 0;

  function pruneCache() {
    if (cache.size <= MAX_CACHE_ENTRIES) return;
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }

  return async function resolveThreadCwd(threadId) {
    if (typeof threadId !== "string" || !SAFE_THREAD_ID_RE.test(threadId)) {
      return null;
    }
    const now = Date.now();
    const cached = cache.get(threadId);
    if (cached && now - cached.at < cached.ttl) {
      return cached.cwd;
    }

    let cwd = null;
    let transientFailure = false;

    // 1. CodexHost mapping-store (covers all external harnesses managed by CodexHost)
    if (hostDataDir) {
      const recordPath = path.join(hostDataDir, "mapping-store", "threads", `${threadId}.json`);
      const res = await withTimeout(readFile(recordPath, "utf8"), IO_TIMEOUT_MS);
      if (res.timedOut) {
        transientFailure = true;
      } else if (!res.error && typeof res.value === "string") {
        try {
          const parsed = JSON.parse(res.value);
          if (typeof parsed?.cwd === "string" && parsed.cwd.trim()) {
            cwd = parsed.cwd.trim();
          }
        } catch {
          // Malformed JSON; ignore safely
        }
      } else if (res.error && res.error.code !== "ENOENT") {
        transientFailure = true;
      }
    }

    // 2. Native Codex state SQLite (strict read-only)
    if (!cwd && !transientFailure) {
      if (cachedDbPaths === null || now - cachedDbCheckedAt > HIT_CACHE_TTL_MS) {
        cachedDbPaths = await findCodexStateDbs(codexHome);
        cachedDbCheckedAt = now;
      }
      for (const dbPath of cachedDbPaths) {
        const res = await queryCodexSqliteCwd(dbPath, threadId);
        if (!res.ok) {
          transientFailure = true;
          continue;
        }
        if (res.cwd) {
          cwd = res.cwd;
          break;
        }
      }
    }

    cache.set(threadId, {
      cwd,
      at: now,
      ttl: transientFailure ? TRANSIENT_MISS_TTL_MS : HIT_CACHE_TTL_MS,
    });
    pruneCache();
    return cwd;
  };
}
