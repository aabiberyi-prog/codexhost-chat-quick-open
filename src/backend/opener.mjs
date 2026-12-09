import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  open as fsOpen,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ALLOWED_OPEN_ACTIONS,
  ALLOWED_URL_SCHEMES,
  BROWSER_NATIVE_IMAGE_MIME,
  BUNDLE_EXECUTABLE_EXTENSIONS,
  CODE_EXTENSIONS,
  EXECUTABLE_EXTENSIONS,
  IMAGE_EXTENSIONS,
  SAFE_PASSIVE_EXTENSIONS,
  TEXT_SCRIPT_EXTENSIONS,
  getLowerExtension,
  normalizeSettings,
} from "../shared/constants.mjs";

const DIRECT_IMAGE_MAX_BYTES = 950_000;
const SVG_MAX_BYTES = 512_000;
const MAX_RETURNED_BINARY_BYTES = 1_100_000;
const SIPS_TIMEOUT_MS = 3_500;
const FS_OP_TIMEOUT_MS = 1_200;
const MAX_THUMB_CACHE_FILES = 60;

function withTimeout(promise, ms, label = "Operation") {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function spawnDetached(command, args, { waitFastExitMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }

    const finishOk = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.unref();
      } catch {
        // Ignore if already exited
      }
      resolve();
    };

    const finishErr = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    child.once("error", finishErr);
    child.once("spawn", () => {
      if (waitFastExitMs <= 0) {
        finishOk();
        return;
      }
      child.once("exit", (code) => {
        if (code === 0 || code === null) finishOk();
        else finishErr(new Error(`Launcher exited with code ${code}`));
      });
      timer = setTimeout(finishOk, waitFastExitMs);
    });
  });
}

function execFileAsync(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      },
    );
  });
}

async function isExecutableFile(candidate) {
  if (!candidate) return false;
  try {
    await withTimeout(access(candidate, fsConstants.X_OK), 400, "access");
    return true;
  } catch {
    return false;
  }
}

async function resolveCommandInPath(name) {
  const pathEnv = process.env.PATH || "";
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Inspect first 4 bytes to distinguish text shebang scripts (`#!`) from compiled binaries
 * (Mach-O, ELF, Windows PE). Properly closes late-resolving file descriptors on timeout.
 */
async function inspectExecutableMagic(filePath) {
  let handle = null;
  let timedOut = false;
  const openPromise = fsOpen(filePath, "r");
  openPromise.then(
    (h) => {
      if (timedOut) void h.close().catch(() => undefined);
    },
    () => undefined,
  );
  try {
    handle = await withTimeout(openPromise, 400, "open");
    const buf = Buffer.alloc(4);
    const { bytesRead } = await withTimeout(handle.read(buf, 0, 4, 0), 400, "read");
    if (bytesRead < 2) return null;
    if (buf[0] === 0x23 && buf[1] === 0x21) return "shebang";
    if (buf[0] === 0x4d && buf[1] === 0x5a) return "binary";
    if (bytesRead < 4) return null;
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return "binary";
    const magic = buf.readUInt32BE(0);
    if (
      magic === 0xfeedface ||
      magic === 0xcefaedfe ||
      magic === 0xfeedfacf ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    ) {
      return "binary";
    }
    return null;
  } catch {
    timedOut = true;
    return null;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

export function createOpenerService(options = {}) {
  const platform = options.platform || process.platform;
  const spawner = options.spawnDetached || spawnDetached;
  const execRunner = options.execFileAsync || execFileAsync;
  const thumbBaseDir = options.thumbBaseDir || options.dataDir || os.tmpdir();
  let thumbDir = options.thumbDir || null;
  let thumbDirPromise = null;
  const thumbCacheOrder = [];
  const thumbCacheSet = new Set();
  const inFlightPreviews = new Map();
  const editorCache = new Map();

  async function cleanupStaleThumbDirs() {
    if (options.thumbDir) return;
    try {
      const entries = await withTimeout(readdir(thumbBaseDir, { withFileTypes: true }), 500, "readdir");
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith(".thumbs-")) {
          const full = path.join(thumbBaseDir, entry.name);
          if (full !== thumbDir) {
            await rm(full, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }
    } catch {
      // Ignore best-effort cleanup errors
    }
  }

  async function ensureThumbDir() {
    if (thumbDir) {
      await mkdir(thumbDir, { recursive: true, mode: 0o700 });
      return thumbDir;
    }
    if (!thumbDirPromise) {
      thumbDirPromise = (async () => {
        await mkdir(thumbBaseDir, { recursive: true, mode: 0o700 });
        await cleanupStaleThumbDirs();
        const created = await mkdtemp(path.join(thumbBaseDir, ".thumbs-"));
        thumbDir = created;
        return created;
      })();
    }
    return thumbDirPromise;
  }

  async function findEditorBinary(preference) {
    const order =
      preference === "cursor"
        ? ["cursor"]
        : preference === "vscode"
          ? ["vscode"]
          : ["cursor", "vscode"];

    for (const editor of order) {
      if (editorCache.has(editor)) {
        const cached = editorCache.get(editor);
        if (cached) return { editor, binary: cached };
        continue;
      }

      const candidates = [];
      if (platform === "darwin") {
        if (editor === "cursor") {
          candidates.push(
            "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
            path.join(os.homedir(), "Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
            "/opt/homebrew/bin/cursor",
            "/usr/local/bin/cursor",
          );
        } else {
          candidates.push(
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            path.join(
              os.homedir(),
              "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            ),
            "/opt/homebrew/bin/code",
            "/usr/local/bin/code",
          );
        }
      } else if (platform === "win32") {
        const localAppData = process.env.LOCALAPPDATA || "";
        if (editor === "cursor" && localAppData) {
          candidates.push(path.join(localAppData, "Programs", "cursor", "Cursor.exe"));
        } else if (editor === "vscode" && localAppData) {
          candidates.push(path.join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"));
        }
      }

      let found = null;
      for (const candidate of candidates) {
        if (await isExecutableFile(candidate)) {
          found = candidate;
          break;
        }
      }
      if (!found) {
        found = await resolveCommandInPath(editor === "cursor" ? "cursor" : "code");
      }
      editorCache.set(editor, found);
      if (found) return { editor, binary: found };
    }
    return null;
  }

  function validateHttpUrl(raw) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) {
      throw new Error("Invalid URL");
    }
    if (/[\x00-\x1f\x7f\s]/u.test(raw)) {
      throw new Error("URL contains invalid characters");
    }
    const parsed = new URL(raw);
    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
      throw new Error(`Blocked URL scheme: ${parsed.protocol}`);
    }
    return parsed.href;
  }

  async function openUrl(rawUrl) {
    const safeUrl = validateHttpUrl(rawUrl);
    if (platform === "darwin") {
      await spawner("/usr/bin/open", [safeUrl], { waitFastExitMs: 350 });
    } else if (platform === "win32") {
      await spawner("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl]);
    } else {
      await spawner("xdg-open", [safeUrl]);
    }
    return { ok: true, effectiveAction: "browser", target: safeUrl };
  }

  async function inspectLocalSecurity(target) {
    const linkInfo = await withTimeout(lstat(target), FS_OP_TIMEOUT_MS, "lstat").catch(() => null);
    if (!linkInfo) throw new Error("Target path does not exist");

    const realTarget = await withTimeout(realpath(target), FS_OP_TIMEOUT_MS, "realpath").catch(
      () => null,
    );
    if (!realTarget) throw new Error("Target path cannot be resolved");

    const realInfo = await withTimeout(stat(realTarget), FS_OP_TIMEOUT_MS, "stat").catch(() => null);
    if (!realInfo || (!realInfo.isFile() && !realInfo.isDirectory())) {
      throw new Error("Target path does not exist");
    }

    const isDir = realInfo.isDirectory();
    const extOrig = getLowerExtension(target);
    const extReal = getLowerExtension(realTarget);

    const isBundleExecutable =
      isDir &&
      (BUNDLE_EXECUTABLE_EXTENSIONS.has(extOrig) || BUNDLE_EXECUTABLE_EXTENSIONS.has(extReal));

    let isExtensionExecutable =
      !isDir &&
      (EXECUTABLE_EXTENSIONS.has(extOrig) || EXECUTABLE_EXTENSIONS.has(extReal));

    // For ANY file outside our passive document/media whitelist (extensionless OR obscure extensions
    // like `.bin`, `.run`, etc.), check POSIX executable bit and binary/shebang magic bytes.
    // Passive media/docs (`.jpg`, `.png`, `.csv`, `.md`, `.pdf`) stay exempt so NFS 0777 shares work cleanly.
    let magicKind = null;
    let isNonPassiveExecutable = false;
    if (!isDir && (!extReal || !SAFE_PASSIVE_EXTENSIONS.has(extReal))) {
      const hasExecBit = platform !== "win32" && (realInfo.mode & 0o111) !== 0;
      magicKind = await inspectExecutableMagic(realTarget);
      isNonPassiveExecutable = hasExecBit || magicKind !== null;
    }

    const isExecutable = isBundleExecutable || isExtensionExecutable || isNonPassiveExecutable;
    // Compiled binaries (Mach-O/ELF/PE) are NEVER treated as editable text scripts!
    const isTextScript =
      !isDir &&
      magicKind !== "binary" &&
      (TEXT_SCRIPT_EXTENSIONS.has(extReal) || magicKind === "shebang");
    const isCode = !isDir && (CODE_EXTENSIONS.has(extReal) || CODE_EXTENSIONS.has(extOrig));

    return {
      realTarget,
      isDir,
      isExecutable,
      isTextScript,
      isCode,
    };
  }

  async function openLocalPath({ target, action, line, col, settings }) {
    if (typeof target !== "string" || !path.isAbsolute(target)) {
      throw new Error("Expected an absolute local path");
    }
    if (/[\x00-\x1f\x7f]/u.test(target)) {
      throw new Error("Path contains control characters");
    }
    const requestedAction = action === undefined || action === null ? "system" : action;
    if (!ALLOWED_OPEN_ACTIONS.has(requestedAction) || requestedAction === "browser") {
      throw new Error(`Unsupported local open action: ${String(requestedAction)}`);
    }

    const { realTarget, isDir, isExecutable, isTextScript, isCode } =
      await inspectLocalSecurity(target);

    let effectiveAction = requestedAction;
    let guarded = false;

    // Security guard: never directly execute scripts, symlinks-to-executables, or .app/.pkg bundles
    if (settings.safeExecutableGuard && isExecutable && effectiveAction === "system") {
      guarded = true;
      if (isTextScript && settings.codeFileEditor !== "system") {
        const ed = await findEditorBinary(settings.codeFileEditor);
        effectiveAction = ed ? "editor" : "reveal";
      } else {
        effectiveAction = "reveal";
      }
    }

    if (effectiveAction === "editor") {
      const editorSpec =
        settings.codeFileEditor === "system"
          ? null
          : await findEditorBinary(settings.codeFileEditor);
      if (editorSpec) {
        const editorArgs = isDir
          ? [realTarget]
          : typeof line === "number" && Number.isSafeInteger(line) && line >= 1
            ? [
                "-g",
                `${realTarget}:${line}${typeof col === "number" && Number.isSafeInteger(col) && col >= 1 ? `:${col}` : ""}`,
              ]
            : [realTarget];
        await spawner(editorSpec.binary, editorArgs);
        return {
          ok: true,
          effectiveAction: "editor",
          editor: editorSpec.editor,
          guarded,
          target: realTarget,
        };
      }
      // Safe fallback: never fall back to system `open` when guarded or opening code/scripts
      if (settings.safeExecutableGuard && (guarded || isExecutable || isCode)) {
        guarded = guarded || isExecutable;
        effectiveAction = "reveal";
      } else {
        effectiveAction = "system";
      }
    }

    if (effectiveAction === "quicklook") {
      if (platform === "darwin") {
        await spawner("/usr/bin/qlmanage", ["-p", realTarget]);
        return { ok: true, effectiveAction: "quicklook", guarded, target: realTarget };
      }
      effectiveAction = settings.safeExecutableGuard && isExecutable ? "reveal" : "system";
    }

    if (effectiveAction === "reveal") {
      if (platform === "darwin") {
        await spawner("/usr/bin/open", ["-R", target], { waitFastExitMs: 350 });
      } else if (platform === "win32") {
        await spawner("explorer.exe", [`/select,${target}`]);
      } else {
        await spawner("xdg-open", [isDir ? realTarget : path.dirname(realTarget)]);
      }
      return { ok: true, effectiveAction: "reveal", guarded, target: realTarget };
    }

    // Final defense-in-depth re-check right before OS `open`
    if (settings.safeExecutableGuard && isExecutable) {
      guarded = true;
      if (platform === "darwin") {
        await spawner("/usr/bin/open", ["-R", target], { waitFastExitMs: 350 });
      } else if (platform === "win32") {
        await spawner("explorer.exe", [`/select,${target}`]);
      } else {
        await spawner("xdg-open", [path.dirname(realTarget)]);
      }
      return { ok: true, effectiveAction: "reveal", guarded, target: realTarget };
    }

    // Default: OS open
    if (platform === "darwin") {
      await spawner("/usr/bin/open", [realTarget], { waitFastExitMs: 350 });
    } else if (platform === "win32") {
      await spawner("explorer.exe", [realTarget]);
    } else {
      await spawner("xdg-open", [realTarget]);
    }
    return { ok: true, effectiveAction: "system", guarded, target: realTarget };
  }

  async function openTarget(params, rawSettings) {
    const settings = normalizeSettings(rawSettings);
    const kind = params?.kind;
    if (kind === "url") {
      return openUrl(params?.target);
    }
    if (params?.clientIsLoopback === false) {
      throw new Error("Local OS open is disabled for non-loopback remote web clients");
    }
    return openLocalPath({
      target: params?.target,
      action: params?.action,
      line: params?.line,
      col: params?.col,
      settings,
    });
  }

  async function rememberThumbFile(filePath) {
    if (thumbCacheSet.has(filePath)) return;
    thumbCacheSet.add(filePath);
    thumbCacheOrder.push(filePath);
    while (thumbCacheOrder.length > MAX_THUMB_CACHE_FILES) {
      const victim = thumbCacheOrder.shift();
      if (victim) {
        thumbCacheSet.delete(victim);
        await rm(victim, { force: true }).catch(() => undefined);
      }
    }
  }

  async function readImagePreview(params) {
    const target = params?.path;
    if (typeof target !== "string" || !path.isAbsolute(target)) {
      throw new Error("Expected an absolute image path");
    }
    const maxDim = Math.max(128, Math.min(1800, Number(params?.maxDim) || 1400));
    const realTarget = await withTimeout(realpath(target), FS_OP_TIMEOUT_MS, "realpath").catch(
      () => null,
    );
    if (!realTarget) throw new Error("Image file not found");

    const info = await withTimeout(stat(realTarget), FS_OP_TIMEOUT_MS, "stat").catch(() => null);
    if (!info || !info.isFile()) {
      throw new Error("Image file not found");
    }
    const ext = getLowerExtension(realTarget);
    if (!IMAGE_EXTENSIONS.has(ext)) {
      throw new Error("Unsupported image extension");
    }

    if (ext === ".svg") {
      if (info.size > SVG_MAX_BYTES) {
        throw new Error("SVG exceeds inline preview limit");
      }
      const bytes = await withTimeout(readFile(realTarget), FS_OP_TIMEOUT_MS, "readFile");
      return {
        mimeType: "image/svg+xml",
        dataUrl: `data:image/svg+xml;base64,${bytes.toString("base64")}`,
        size: info.size,
        scaled: false,
      };
    }

    const nativeMime = BROWSER_NATIVE_IMAGE_MIME[ext];
    if (nativeMime && info.size <= DIRECT_IMAGE_MAX_BYTES && maxDim >= 1000) {
      const bytes = await withTimeout(readFile(realTarget), FS_OP_TIMEOUT_MS, "readFile");
      return {
        mimeType: nativeMime,
        dataUrl: `data:${nativeMime};base64,${bytes.toString("base64")}`,
        size: info.size,
        scaled: false,
      };
    }

    if (platform === "darwin") {
      const cacheKey = createHash("sha256")
        .update(`${realTarget}|${info.size}|${Math.floor(info.mtimeMs)}|${maxDim}`)
        .digest("hex")
        .slice(0, 24);

      if (inFlightPreviews.has(cacheKey)) {
        return inFlightPreviews.get(cacheKey);
      }

      const task = (async () => {
        const dir = await ensureThumbDir();
        const outPath = path.join(dir, `${cacheKey}.jpg`);
        let cachedBytes = await readFile(outPath).catch(() => null);
        if (!cachedBytes) {
          // Single sips run only (capped well under host's 10s SIGKILL wall); use lower quality/dim for huge sources
          const effectiveDim = info.size > 3_500_000 ? Math.min(maxDim, 1280) : maxDim;
          const quality = maxDim <= 600 ? "76" : info.size > 3_500_000 ? "75" : "82";
          const tmpOut = path.join(
            dir,
            `${cacheKey}.${randomBytes(4).toString("hex")}.tmp.jpg`,
          );
          try {
            await execRunner(
              "/usr/bin/sips",
              [
                "-s",
                "format",
                "jpeg",
                "-s",
                "formatOptions",
                quality,
                "-Z",
                String(effectiveDim),
                realTarget,
                "--out",
                tmpOut,
              ],
              SIPS_TIMEOUT_MS,
            );
            await rename(tmpOut, outPath);
            await rememberThumbFile(outPath);
            cachedBytes = await readFile(outPath);
          } finally {
            await rm(tmpOut, { force: true }).catch(() => undefined);
          }
        }
        if (!cachedBytes || cachedBytes.length > MAX_RETURNED_BINARY_BYTES) {
          throw new Error("Preview image exceeds IPC size budget");
        }
        return {
          mimeType: "image/jpeg",
          dataUrl: `data:image/jpeg;base64,${cachedBytes.toString("base64")}`,
          size: info.size,
          scaled: true,
        };
      })().finally(() => {
        inFlightPreviews.delete(cacheKey);
      });

      inFlightPreviews.set(cacheKey, task);
      return task;
    }

    if (nativeMime && info.size <= MAX_RETURNED_BINARY_BYTES) {
      const bytes = await withTimeout(readFile(realTarget), FS_OP_TIMEOUT_MS, "readFile");
      return {
        mimeType: nativeMime,
        dataUrl: `data:${nativeMime};base64,${bytes.toString("base64")}`,
        size: info.size,
        scaled: false,
      };
    }
    throw new Error("Image too large for inline preview on this platform");
  }

  async function health() {
    const cursor = await findEditorBinary("cursor");
    const vscode = await findEditorBinary("vscode");
    return {
      platform,
      quickLookSupported: platform === "darwin",
      editors: {
        cursor: Boolean(cursor),
        vscode: Boolean(vscode),
      },
    };
  }

  async function dispose() {
    inFlightPreviews.clear();
    thumbCacheOrder.length = 0;
    thumbCacheSet.clear();
    const targetDir = thumbDir;
    thumbDir = null;
    thumbDirPromise = null;
    if (targetDir) {
      await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    openTarget,
    readImagePreview,
    health,
    dispose,
  };
}
