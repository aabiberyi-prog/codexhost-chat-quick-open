import { realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BUNDLE_EXECUTABLE_EXTENSIONS,
  CODE_EXTENSIONS,
  EXECUTABLE_EXTENSIONS,
  IMAGE_EXTENSIONS,
  getLowerExtension,
  normalizeSettings,
} from "../shared/constants.mjs";
import { parseCandidate } from "../shared/candidate-parser.mjs";

const MAX_ITEMS_PER_BATCH = 64;
const MAX_ANCHORS_PER_BATCH = 32;
const MAX_PROBES_PER_ITEM = 14;
const RESERVED_CWD_PROBES = 2;
const MAX_CACHE_ENTRIES = 1000;
const POSITIVE_TTL_MS = 20_000;
const NEGATIVE_TTL_MS = 15_000;
const DEFAULT_BATCH_BUDGET_MS = 1800;
const SINGLE_STAT_TIMEOUT_MS = 500;
const MOUNT_BREAKER_THRESHOLD = 2;
const MOUNT_BREAKER_COOLDOWN_MS = 45_000;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(
      (value) => ({ status: "ok", value }),
      (error) => ({ status: "err", error }),
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: "timeout" }), ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function expandTilde(inputPath, homeDir) {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function isIgnoredSystemArtifact(targetPath) {
  const parts = targetPath.split(/[/\\]+/u);
  return parts.some((part) => part === "@eaDir" || part.startsWith("._"));
}

/**
 * Granular mount/network root key so a hung NFS/SMB/FUSE/CloudStorage mount trips its own
 * circuit breaker without tripping local disk `/`.
 */
function mountKeyFor(absPath, homeDir) {
  const parsed = path.parse(absPath);
  const rel = absPath.slice(parsed.root.length);
  const parts = rel.split(/[/\\]+/u).filter(Boolean);
  if (parts[0] === "Volumes" && parts[1]) return `/Volumes/${parts[1]}`;
  if ((parts[0] === "mnt" || parts[0] === "media") && parts[1]) return `/${parts[0]}/${parts[1]}`;
  if (homeDir && absPath.startsWith(homeDir + path.sep)) {
    const homeRel = absPath.slice(homeDir.length + 1).split(/[/\\]+/u).filter(Boolean);
    if (homeRel[0] === "Library" && homeRel[1] === "CloudStorage" && homeRel[2]) {
      return path.join(homeDir, "Library", "CloudStorage", homeRel[2]);
    }
    if ((homeRel[0] === "mnt" || homeRel[0] === "Mounts") && homeRel[1]) {
      return path.join(homeDir, homeRel[0], homeRel[1]);
    }
  }
  return parsed.root || "/";
}

function parseExtraRoots(raw, homeDir) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const roots = [];
  const seen = new Set();
  for (const part of raw.split(/[,;\n]+/u)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const isTilde = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
    const expanded = isTilde ? expandTilde(trimmed, homeDir) : trimmed;
    if (!path.isAbsolute(expanded)) continue;
    const normalized = path.resolve(expanded);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      roots.push(normalized);
      if (roots.length >= 4) break;
    }
  }
  return roots;
}

function firstPathSegment(relPath) {
  const normalized = relPath.replace(/^\.[\\/]+/u, "");
  const parts = normalized.split(/[/\\]+/u).filter(Boolean);
  return parts.length >= 2 ? parts[0] : null;
}

function isContainedWithin(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Resolve relPath inside baseDir and enforce literal containment so `../` traversal
 * cannot escape outside baseDir.
 */
function safeJoinWithinBase(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const joined = path.resolve(resolvedBase, relPath);
  if (isIgnoredSystemArtifact(joined)) return null;
  if (!isContainedWithin(resolvedBase, joined)) return null;
  return { baseDir: resolvedBase, targetPath: joined };
}

export function createPathResolver(options = {}) {
  const statFn = options.stat || fsStat;
  const realpathFn = options.realpath || fsRealpath;
  const homeDir = options.homeDir || os.homedir();
  const resolveThreadCwd = options.resolveThreadCwd || (async () => null);
  const batchBudgetMs = options.batchBudgetMs ?? DEFAULT_BATCH_BUDGET_MS;
  const statTimeoutMs = options.statTimeoutMs ?? SINGLE_STAT_TIMEOUT_MS;
  const statCache = new Map();
  const realpathCache = new Map();
  const inFlightStats = new Map();
  const mountHealth = new Map(); // mountKey -> { consecutiveTimeouts, openUntil, hungInFlight }

  function pruneCache(map) {
    if (map.size <= MAX_CACHE_ENTRIES) return;
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }

  function getMountEntry(key) {
    let entry = mountHealth.get(key);
    if (!entry) {
      entry = { consecutiveTimeouts: 0, openUntil: 0, hungInFlight: 0 };
      mountHealth.set(key, entry);
    }
    return entry;
  }

  function isMountTripped(targetPath) {
    const key = mountKeyFor(targetPath, homeDir);
    const entry = mountHealth.get(key);
    if (!entry) return false;
    // Keep circuit breaker open while hung underlying stats are STILL occupying Node's thread pool!
    if (entry.hungInFlight >= MOUNT_BREAKER_THRESHOLD) return true;
    if (entry.openUntil === 0) return false;
    if (Date.now() < entry.openUntil) return true;
    entry.consecutiveTimeouts = 0;
    entry.openUntil = 0;
    return false;
  }

  function recordMountOutcome(targetPath, timedOut) {
    const key = mountKeyFor(targetPath, homeDir);
    const entry = getMountEntry(key);
    if (timedOut) {
      entry.consecutiveTimeouts += 1;
      if (entry.consecutiveTimeouts >= MOUNT_BREAKER_THRESHOLD) {
        entry.openUntil = Date.now() + MOUNT_BREAKER_COOLDOWN_MS;
      }
    } else {
      entry.consecutiveTimeouts = 0;
      entry.openUntil = 0;
    }
  }

  async function realpathCached(targetPath) {
    const now = Date.now();
    const cached = realpathCache.get(targetPath);
    if (cached && now - cached.at < POSITIVE_TTL_MS) return cached.real;
    const res = await withTimeout(realpathFn(targetPath), statTimeoutMs);
    if (res.status !== "ok" || typeof res.value !== "string") return null;
    realpathCache.set(targetPath, { real: res.value, at: Date.now() });
    pruneCache(realpathCache);
    return res.value;
  }

  async function statCached(targetPath) {
    if (!targetPath || isIgnoredSystemArtifact(targetPath)) {
      return { status: "missing", info: null };
    }
    if (isMountTripped(targetPath)) {
      return { status: "timeout", info: null };
    }
    const now = Date.now();
    const cached = statCache.get(targetPath);
    if (cached) {
      const ttl = cached.info ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
      if (now - cached.at < ttl) {
        return { status: cached.info ? "ok" : "missing", info: cached.info };
      }
      statCache.delete(targetPath);
    }

    if (inFlightStats.has(targetPath)) {
      return inFlightStats.get(targetPath);
    }

    const mountKey = mountKeyFor(targetPath, homeDir);
    const rawStatPromise = statFn(targetPath);
    let timedOutFlag = false;

    // Decrement hungInFlight whenever the underlying OS stat eventually unblocks
    rawStatPromise.then(
      () => {
        if (timedOutFlag) {
          const e = mountHealth.get(mountKey);
          if (e && e.hungInFlight > 0) e.hungInFlight -= 1;
        }
      },
      () => {
        if (timedOutFlag) {
          const e = mountHealth.get(mountKey);
          if (e && e.hungInFlight > 0) e.hungInFlight -= 1;
        }
      },
    );

    const task = (async () => {
      const res = await withTimeout(rawStatPromise, statTimeoutMs);
      if (res.status === "timeout") {
        timedOutFlag = true;
        const e = getMountEntry(mountKey);
        e.hungInFlight += 1;
        recordMountOutcome(targetPath, true);
        return { status: "timeout", info: null };
      }
      recordMountOutcome(targetPath, false);

      if (res.status === "err") {
        const code = res.error?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          statCache.set(targetPath, { info: null, at: Date.now() });
          pruneCache(statCache);
          return { status: "missing", info: null };
        }
        // Transient NFS errors (e.g. ESTALE / EIO / ETIMEDOUT) are never negative-cached
        return { status: "error", info: null };
      }

      const raw = res.value;
      if (raw && (raw.isFile() || raw.isDirectory())) {
        const info = {
          kind: raw.isDirectory() ? "dir" : "file",
          size: typeof raw.size === "number" ? raw.size : 0,
          mtimeMs: typeof raw.mtimeMs === "number" ? Math.floor(raw.mtimeMs) : 0,
        };
        statCache.set(targetPath, { info, at: Date.now() });
        pruneCache(statCache);
        return { status: "ok", info };
      }
      return { status: "missing", info: null };
    })().finally(() => {
      inFlightStats.delete(targetPath);
    });

    inFlightStats.set(targetPath, task);
    return task;
  }

  async function resolveAnchorDirectory(rawAnchor) {
    if (typeof rawAnchor !== "string" || !rawAnchor.trim()) return { dir: null, timedOut: false };
    const parsed = parseCandidate(rawAnchor, { resolveBareFilenames: false });
    if (!parsed || parsed.kind !== "path" || !parsed.isAnchorCandidate) {
      return { dir: null, timedOut: false };
    }
    const expanded = path.resolve(expandTilde(parsed.rawPath, homeDir));
    const res = await statCached(expanded);
    if (res.status === "timeout" || res.status === "error") {
      return { dir: null, timedOut: true };
    }
    if (res.status !== "ok" || !res.info) {
      return { dir: null, timedOut: false };
    }
    return {
      dir: res.info.kind === "dir" ? expanded : path.dirname(expanded),
      timedOut: false,
    };
  }

  function buildProbeList(relPath, precedingDirs, otherDirs, threadCwd, extraRoots) {
    const anchorBudget = MAX_PROBES_PER_ITEM - RESERVED_CWD_PROBES;
    const probes = [];
    const seen = new Set();
    const push = (joinedObj, limit) => {
      if (!joinedObj || seen.has(joinedObj.targetPath) || probes.length >= limit) return;
      seen.add(joinedObj.targetPath);
      probes.push(joinedObj);
    };

    const allAnchorDirs = [];
    const seenAnchors = new Set();
    for (const dir of [...precedingDirs, ...otherDirs]) {
      if (dir && !seenAnchors.has(dir)) {
        seenAnchors.add(dir);
        allAnchorDirs.push(dir);
      }
    }

    // Priority 1: Overlapping prefix join
    const leadSeg = firstPathSegment(relPath);
    if (leadSeg) {
      for (const dir of allAnchorDirs) {
        if (path.basename(dir) === leadSeg) {
          const parent = path.dirname(dir);
          if (parent && parent !== dir) {
            push(safeJoinWithinBase(parent, relPath), anchorBudget);
          }
        }
      }
      if (threadCwd && path.basename(threadCwd) === leadSeg) {
        const parent = path.dirname(threadCwd);
        if (parent && parent !== threadCwd) {
          push(safeJoinWithinBase(parent, relPath), anchorBudget);
        }
      }
    }

    // Priority 2: Nearest preceding anchor directories + their 1-level parent
    for (const dir of precedingDirs.slice(0, 4)) {
      push(safeJoinWithinBase(dir, relPath), anchorBudget);
      const parent = path.dirname(dir);
      if (parent && parent !== dir && parent !== path.parse(dir).root) {
        push(safeJoinWithinBase(parent, relPath), anchorBudget);
      }
    }

    // Priority 3: Other anchor directories in the same message / recent turns + 1-level parent
    for (const dir of otherDirs.slice(0, 3)) {
      push(safeJoinWithinBase(dir, relPath), anchorBudget);
      const parent = path.dirname(dir);
      if (parent && parent !== dir && parent !== path.parse(dir).root) {
        push(safeJoinWithinBase(parent, relPath), anchorBudget);
      }
    }

    // Priority 4 (reserved slots): Active thread cwd & extra search roots
    if (threadCwd) {
      push(safeJoinWithinBase(threadCwd, relPath), MAX_PROBES_PER_ITEM);
    }
    for (const root of extraRoots) {
      push(safeJoinWithinBase(root, relPath), MAX_PROBES_PER_ITEM);
    }

    return probes;
  }

  function decorateMatch(resolvedPath, statInfo, parsed) {
    const ext = getLowerExtension(resolvedPath);
    const isBundleExecutable = statInfo.kind === "dir" && BUNDLE_EXECUTABLE_EXTENSIONS.has(ext);
    const isImage = statInfo.kind === "file" && IMAGE_EXTENSIONS.has(ext);
    const isExecutable =
      isBundleExecutable || (statInfo.kind === "file" && EXECUTABLE_EXTENSIONS.has(ext));
    const isCode = statInfo.kind === "file" && CODE_EXTENSIONS.has(ext);
    const category =
      statInfo.kind === "dir" && !isBundleExecutable
        ? "dir"
        : isImage
          ? "image"
          : isCode
            ? "code"
            : "file";
    return {
      resolvedPath,
      kind: statInfo.kind,
      category,
      ext,
      size: statInfo.size,
      mtimeMs: statInfo.mtimeMs,
      isImage,
      isCode,
      isExecutable,
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
      ...(parsed.col !== undefined ? { col: parsed.col } : {}),
    };
  }

  async function resolveBatch(params, rawSettings) {
    const startedAt = Date.now();
    const deadlineAt = startedAt + batchBudgetMs;
    const settings = normalizeSettings(rawSettings);
    const rawItems = Array.isArray(params?.items) ? params.items.slice(0, MAX_ITEMS_PER_BATCH) : [];
    const rawAnchors = Array.isArray(params?.anchors)
      ? params.anchors.slice(0, MAX_ANCHORS_PER_BATCH)
      : [];

    const results = {};
    const processedIds = [];
    const absoluteItems = [];
    const relativeItems = [];

    for (const item of rawItems) {
      if (!item || typeof item.id !== "string" || typeof item.text !== "string") continue;
      const parsed = parseCandidate(item.text, {
        resolveBareFilenames: settings.resolveBareFilenames,
      });
      if (!parsed) {
        processedIds.push(item.id);
        continue;
      }
      if (parsed.kind === "url") {
        results[item.id] = { kind: "url", category: "url", url: parsed.url };
        processedIds.push(item.id);
        continue;
      }
      const entry = { item, parsed };
      if (parsed.isAbsolute || parsed.isTilde) absoluteItems.push(entry);
      else relativeItems.push(entry);
    }

    // 1. Resolve absolute & tilde paths FIRST
    for (const { item, parsed } of absoluteItems) {
      if (Date.now() > deadlineAt) break;
      const expanded = path.resolve(expandTilde(parsed.rawPath, homeDir));
      const res = await statCached(expanded);
      if (res.status === "timeout" || res.status === "error") continue;
      processedIds.push(item.id);
      if (res.status === "ok" && res.info) {
        results[item.id] = decorateMatch(expanded, res.info, parsed);
      }
    }

    // 2. Resolve relative paths & bare filenames
    let threadCwd =
      typeof params?.cwd === "string" &&
      params.cwd.trim() &&
      path.isAbsolute(expandTilde(params.cwd.trim(), homeDir))
        ? path.resolve(expandTilde(params.cwd.trim(), homeDir))
        : null;

    if (relativeItems.length > 0 && Date.now() <= deadlineAt) {
      if (!threadCwd && typeof params?.threadId === "string" && params.threadId.trim()) {
        const lookedUp = await resolveThreadCwd(params.threadId.trim());
        if (lookedUp && path.isAbsolute(lookedUp)) {
          threadCwd = path.resolve(lookedUp);
        }
      }

      const extraRoots = parseExtraRoots(settings.extraSearchRoots, homeDir);
      const resolvedAnchorDirs = new Array(rawAnchors.length).fill(null);
      let anyAnchorTimedOut = false;
      for (let i = 0; i < rawAnchors.length; i += 1) {
        if (Date.now() > deadlineAt) {
          anyAnchorTimedOut = true;
          break;
        }
        const anchorRes = await resolveAnchorDirectory(rawAnchors[i]);
        resolvedAnchorDirs[i] = anchorRes.dir;
        if (anchorRes.timedOut) anyAnchorTimedOut = true;
      }

      for (const { item, parsed } of relativeItems) {
        if (Date.now() > deadlineAt) break;
        const precedingIndices = Array.isArray(item.precedingAnchorIndices)
          ? item.precedingAnchorIndices
          : [];
        const precedingSet = new Set();
        const precedingDirs = [];
        for (let i = precedingIndices.length - 1; i >= 0; i -= 1) {
          const idx = precedingIndices[i];
          const dir = resolvedAnchorDirs[idx];
          if (dir && !precedingSet.has(dir)) {
            precedingSet.add(dir);
            precedingDirs.push(dir);
          }
        }
        const otherDirs = [];
        for (let i = resolvedAnchorDirs.length - 1; i >= 0; i -= 1) {
          const dir = resolvedAnchorDirs[i];
          if (dir && !precedingSet.has(dir) && !otherDirs.includes(dir)) {
            otherDirs.push(dir);
          }
        }

        const probes = buildProbeList(
          parsed.rawPath,
          precedingDirs,
          otherDirs,
          threadCwd,
          extraRoots,
        );

        let hitTransient = anyAnchorTimedOut;
        let matched = false;
        for (const { baseDir, targetPath } of probes) {
          if (Date.now() > deadlineAt) {
            hitTransient = true;
            break;
          }
          const res = await statCached(targetPath);
          if (res.status === "timeout" || res.status === "error") {
            hitTransient = true;
            continue;
          }
          if (res.status === "ok" && res.info) {
            // Symlink escape guard: ensure real target stays within real baseDir for relative probes
            const [realBase, realTarget] = await Promise.all([
              realpathCached(baseDir),
              realpathCached(targetPath),
            ]);
            if (realBase && realTarget && !isContainedWithin(realBase, realTarget)) {
              continue;
            }
            results[item.id] = decorateMatch(targetPath, res.info, parsed);
            matched = true;
            break;
          }
        }
        if (matched || !hitTransient) {
          processedIds.push(item.id);
        }
      }
    }

    return {
      threadCwd,
      results,
      processedIds,
      elapsedMs: Date.now() - startedAt,
    };
  }

  return {
    resolveBatch,
    statCached,
    clearCache() {
      statCache.clear();
      realpathCache.clear();
      mountHealth.clear();
    },
  };
}
