import {
  ALLOWED_URL_SCHEMES,
  KNOWN_BARE_EXTENSIONS,
  KNOWN_EXTENSIONLESS_FILENAMES,
  getLowerExtension,
} from "./constants.mjs";

const MAX_CANDIDATE_LENGTH = 1024;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const CLI_FLAG_RE = /^--?[A-Za-z0-9]/u;
const PURE_NUMBER_OR_VERSION_RE = /^v?\d+(?:\.\d+)*$/iu;
const RATIO_RE = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u;
const MEASUREMENT_RE =
  /^\d+(?:[.,]\d+)?\s*(?:B|KB|MB|GB|TB|KiB|MiB|GiB|px|em|rem|vh|vw|ms|s|min|h|%|²|³|mm|cm|m|g|kg|dpi|fps|tok\/s)$/iu;
const UNSAFE_CHARS_RE = /[\x00-\x1f\x7f<>|*?`$;\n\r\t]/u;
const SHELL_OR_CODE_OP_RE = /(?:&&|\|\||=>|===|!==|==|!=|::|\+=|-=|\*=|\/=|\$\{)/u;
const SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]*):/iu;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/u;
const FILE_URL_RE = /^file:\/\//iu;
const FUNCTION_CALL_RE = /^[A-Za-z_$][A-Za-z0-9_$.]*\([^)]*\)$/u;

function stripWrappingDelimiters(value) {
  let out = value.trim();
  if (
    (out.startsWith("<") && out.endsWith(">")) ||
    (out.startsWith('"') && out.endsWith('"')) ||
    (out.startsWith("'") && out.endsWith("'"))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function parseUrlCandidate(value) {
  const match = SCHEME_PREFIX_RE.exec(value);
  if (!match) return null;
  const scheme = `${match[1].toLowerCase()}:`;
  if (scheme === "file:") return null;
  if (!ALLOWED_URL_SCHEMES.has(scheme)) {
    return { rejected: true };
  }
  if (/\s/u.test(value)) return { rejected: true };
  try {
    const parsed = new URL(value);
    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) return { rejected: true };
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (!parsed.hostname || parsed.hostname.length > 253)
    ) {
      return { rejected: true };
    }
    return {
      kind: "url",
      url: parsed.href,
      rawText: value,
    };
  } catch {
    return { rejected: true };
  }
}

function parseLineFragment(fragment) {
  if (!fragment) return undefined;
  const fragMatch = /^L(\d+)(?:-L?\d+)?$/iu.exec(fragment);
  if (!fragMatch) return undefined;
  const parsedLine = Number(fragMatch[1]);
  return Number.isSafeInteger(parsedLine) && parsedLine >= 1 ? parsedLine : undefined;
}

function extractColonLineAndColumn(pathPart) {
  // Preserve Windows drive colon (C:\...) by only matching suffix after index 2.
  // Supports `:42`, `:42:8`, `:42-50`, and Codex chip ranges `:10:2-12:4`.
  const colonMatch = /:(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?$/u.exec(pathPart);
  if (!colonMatch || colonMatch.index <= 2) {
    return { pathPart };
  }
  const parsedLine = Number(colonMatch[1]);
  const parsedCol = colonMatch[2] !== undefined ? Number(colonMatch[2]) : undefined;
  if (!Number.isSafeInteger(parsedLine) || parsedLine < 1) {
    return { pathPart };
  }
  return {
    pathPart: pathPart.slice(0, colonMatch.index),
    line: parsedLine,
    ...(parsedCol !== undefined && Number.isSafeInteger(parsedCol) && parsedCol >= 1
      ? { col: parsedCol }
      : {}),
  };
}

function extractLineAndColumn(input) {
  let pathPart = input;
  let line;
  let col;

  const hashIndex = pathPart.indexOf("#");
  if (hashIndex > 0) {
    const parsedLine = parseLineFragment(pathPart.slice(hashIndex + 1));
    if (parsedLine !== undefined) {
      line = parsedLine;
      pathPart = pathPart.slice(0, hashIndex);
    }
  }

  if (line === undefined) {
    const extracted = extractColonLineAndColumn(pathPart);
    pathPart = extracted.pathPart;
    line = extracted.line;
    col = extracted.col;
  }

  return { pathPart, line, col };
}

function parseFileUrlCandidate(value) {
  if (!FILE_URL_RE.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "file:") return null;
    if (parsed.hostname && parsed.hostname !== "localhost") return null;
    if (parsed.search) return null;

    // Parse line/col on the RAW (still percent-encoded) pathname & fragment BEFORE decoding,
    // so `%23L12` (#L12) and `%3A12` (:12) inside literal filenames are never mistaken for line numbers.
    let rawPathname = parsed.pathname;
    if (/^\/[A-Za-z]:\//u.test(rawPathname)) {
      rawPathname = rawPathname.slice(1);
    }
    let line = parsed.hash ? parseLineFragment(parsed.hash.slice(1)) : undefined;
    let col;
    if (line === undefined) {
      const colonRes = extractColonLineAndColumn(rawPathname);
      rawPathname = colonRes.pathPart;
      line = colonRes.line;
      col = colonRes.col;
    }
    const decodedPath = decodeURIComponent(rawPathname);

    if (!decodedPath || UNSAFE_CHARS_RE.test(decodedPath)) return null;
    return {
      kind: "path",
      rawPath: decodedPath,
      rawText: value,
      isAbsolute: true,
      isTilde: false,
      isRelative: false,
      isBareFilename: false,
      hasSeparator: true,
      isAnchorCandidate: true,
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
    };
  } catch {
    return null;
  }
}

function looksLikePlausibleBareFilename(pathPart) {
  if (KNOWN_EXTENSIONLESS_FILENAMES.has(pathPart)) return true;
  if (pathPart === "." || pathPart === "..") return false;
  if (/[{}[\]=+@!~^]/u.test(pathPart)) return false;
  if (FUNCTION_CALL_RE.test(pathPart)) return false;
  // Reject prose-like sentences (too many spaces or sentence punctuation).
  const spaceCount = (pathPart.match(/ /gu) || []).length;
  if (spaceCount > 6 || /  /u.test(pathPart)) return false;
  if (/[，。；：！？]/u.test(pathPart)) return false;

  const ext = getLowerExtension(pathPart);
  if (!ext || !KNOWN_BARE_EXTENSIONS.has(ext)) return false;

  // Avoid dotted code member chains like foo.bar.baz.ts unless it is a common filename pattern.
  const dotCount = (pathPart.match(/\./gu) || []).length;
  if (
    dotCount >= 3 &&
    spaceCount === 0 &&
    !/\.(?:d\.ts|tar\.gz|test\.[jt]sx?|spec\.[jt]sx?|module\.css|gcode\.3mf|config\.[mc]?[jt]s)$/iu.test(
      pathPart,
    )
  ) {
    return false;
  }

  return true;
}

/**
 * Parse an inline code token or link href into a structured candidate (URL or local path),
 * or return null when it is clearly not an openable target.
 */
export function parseCandidate(rawInput, options = {}) {
  if (typeof rawInput !== "string") return null;
  const allowBareFilename = options.resolveBareFilenames !== false;
  const trimmed = stripWrappingDelimiters(rawInput);
  if (!trimmed || trimmed.length > MAX_CANDIDATE_LENGTH) return null;
  if (/[\x00-\x1f\x7f\n\r\t]/u.test(trimmed)) return null;

  // 1. file:// URLs
  if (/^file:/iu.test(trimmed)) {
    return parseFileUrlCandidate(trimmed);
  }

  // 2. http(s):// / mailto: URLs (and reject dangerous schemes like javascript:/data:)
  if (!WINDOWS_ABS_RE.test(trimmed) && SCHEME_PREFIX_RE.test(trimmed)) {
    const urlResult = parseUrlCandidate(trimmed);
    if (urlResult) {
      return urlResult.rejected ? null : urlResult;
    }
  }

  // 3. Fast negative filters for non-path tokens
  if (
    HEX_COLOR_RE.test(trimmed) ||
    CLI_FLAG_RE.test(trimmed) ||
    PURE_NUMBER_OR_VERSION_RE.test(trimmed) ||
    RATIO_RE.test(trimmed) ||
    MEASUREMENT_RE.test(trimmed) ||
    UNSAFE_CHARS_RE.test(trimmed) ||
    SHELL_OR_CODE_OP_RE.test(trimmed)
  ) {
    return null;
  }

  // Reject CLI invocations like "git status --short"
  if (/\s--?[A-Za-z0-9]/u.test(trimmed)) return null;

  const { pathPart, line, col } = extractLineAndColumn(trimmed);
  if (!pathPart || pathPart === "/" || pathPart === "~" || pathPart === "." || pathPart === "..") {
    return null;
  }
  if (/^[/\\]{2}/u.test(pathPart)) return null; // Reject UNC / protocol-relative

  const isTilde = pathPart.startsWith("~/") || pathPart.startsWith("~\\");
  const isPosixAbs = pathPart.startsWith("/") && !pathPart.startsWith("//");
  const isWinAbs = WINDOWS_ABS_RE.test(pathPart);
  const isAbsolute = isPosixAbs || isWinAbs;
  const hasSeparator = pathPart.includes("/") || pathPart.includes("\\");

  if (isAbsolute || isTilde) {
    // Reject obvious slash-commands with spaces like "/plan fix bug" unless it has a nested path segment
    if (isPosixAbs && !pathPart.slice(1).includes("/") && /\s/u.test(pathPart)) {
      return null;
    }
    return {
      kind: "path",
      rawPath: pathPart,
      rawText: trimmed,
      isAbsolute,
      isTilde,
      isRelative: false,
      isBareFilename: false,
      hasSeparator: true,
      isAnchorCandidate: true,
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
    };
  }

  if (hasSeparator) {
    // Reject expressions like "a / b", "3/4", "1/22", "yes/no", "HTML/JS/CSS"
    if (/\s[/\\]|[/\\]\s/u.test(pathPart)) return null;
    const segments = pathPart.split(/[/\\]+/u).filter(Boolean);
    if (segments.length < 2) return null;
    if (segments.every((seg) => /^\d+$/u.test(seg))) return null;
    if (
      segments.every((seg) => /^[A-Z0-9]{1,8}$/u.test(seg)) &&
      !getLowerExtension(segments[segments.length - 1])
    ) {
      return null;
    }
    if (FUNCTION_CALL_RE.test(pathPart)) return null;

    return {
      kind: "path",
      rawPath: pathPart,
      rawText: trimmed,
      isAbsolute: false,
      isTilde: false,
      isRelative: true,
      isBareFilename: false,
      hasSeparator: true,
      isAnchorCandidate: false,
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
    };
  }

  // Bare filename without directory separator (e.g. WB01.jpg, sku Black.png, SKILL.md, .env)
  if (!allowBareFilename) return null;
  if (!looksLikePlausibleBareFilename(pathPart)) return null;

  return {
    kind: "path",
    rawPath: pathPart,
    rawText: trimmed,
    isAbsolute: false,
    isTilde: false,
    isRelative: true,
    isBareFilename: true,
    hasSeparator: false,
    isAnchorCandidate: false,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
  };
}

/**
 * Extract absolute or tilde path anchors from plain prose text, supporting Unicode
 * directory names and single-spaced folder names like `/Volumes/projects/My Workspace/a.md`.
 */
export function extractAnchorPathsFromProse(text) {
  if (typeof text !== "string" || !text) return [];
  const found = [];
  const seen = new Set();
  // Match ~/..., /seg/..., or C:\... supporting Unicode segments and single-spaced folder/file names
  // without greedily absorbing trailing prose words.
  const word = `[^\\s/\\\\<>\`"'()\\[\\]{}，。；：！？,]+`;
  const dirSeg = `${word}(?: ${word})?`;
  const tailFile = `${word}(?: ${word}\\.[A-Za-z0-9]{1,10})?`;
  const pattern = new RegExp(
    `(?:^|[\\s(\\[{"'（【：:])((?:~\\/|\\/${word}\\/|[A-Za-z]:\\\\)(?:${dirSeg}[\\/\\\\])*${tailFile})`,
    "gu",
  );
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[1].replace(/[.,;:!?)]+$/u, "").trim();
    if (!raw || seen.has(raw)) continue;
    const parsed = parseCandidate(raw, { resolveBareFilenames: false });
    if (parsed && parsed.kind === "path" && parsed.isAnchorCandidate) {
      seen.add(raw);
      found.push(parsed.rawPath);
      if (found.length >= 16) break;
    }
  }
  return found;
}
