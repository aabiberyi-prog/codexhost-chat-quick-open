import { normalizeSettings } from "./constants.mjs";
import { extractAnchorPathsFromProse, parseCandidate } from "./candidate-parser.mjs";
import { getLabels } from "./i18n.mjs";
import { createOverlayUI } from "./overlay-ui.mjs";

const EXTENSION_VERSION = typeof __CQO_VERSION__ === "string" ? __CQO_VERSION__ : "dev";
const SCAN_DEBOUNCE_MS = 200;
const SCAN_MAX_WAIT_MS = 1000;
const UNPROCESSED_RETRY_MS = 2500;
const MAX_UNPROCESSED_RETRIES = 2;
const CLIENT_RPC_TIMEOUT_MS = 12_000;
const MAX_BATCH_SIZE = 64;
const MAX_CONVERSATION_ANCHORS = 32;
const CATEGORY_MARKERS = ["file", "dir", "image", "code", "url"];
const TURN_CONTAINER_SELECTOR =
  "[data-turn-key], [data-local-conversation-item-target-ids], [data-message-id], article";

// Covers BOTH real Codex Desktop (`span[data-markdown-copy="inline-code"]`, `[data-prompt-link-href]`,
// `[data-file-reference]`) AND CH Web / standard Markdown (`code`, `a[href^="file:"]`)
const CANDIDATE_SELECTOR =
  '[data-markdown-copy="inline-code"], [data-prompt-link-href], [data-file-reference], code, a[href^="file:"], a[href^="FILE:"]';

function withClientTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("RPC timed out")), ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function textFingerprint(str) {
  const len = str.length;
  if (len <= 128) return `${len}:${str}`;
  let hash = 2166136261;
  const step = Math.max(1, Math.floor(len / 64));
  for (let i = 0; i < len; i += step) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${len}:${hash >>> 0}:${str.slice(0, 48)}:${str.slice(-48)}`;
}

function isHiddenByAncestor(el) {
  if (!el || el.nodeType !== 1) return true;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return true;
  return false;
}

function isEditableOrIgnored(el) {
  if (!el || el.nodeType !== 1) return true;
  if (
    el.closest(
      'pre, [data-markdown-copy="code-block"], textarea, input, select, [contenteditable="true"], [contenteditable=""]',
    )
  ) {
    return true;
  }
  if (el.closest(".cqo-overlay-root")) return true;
  if (
    el.closest(
      '[data-app-action-sidebar-scroll], [data-cx-region="sidebar"], [data-cx-region="topbar"]',
    )
  ) {
    return true;
  }
  if (el.closest('[data-streaming="true"]')) return true;
  if (isHiddenByAncestor(el)) return true;
  return false;
}

function getCandidateRawText(el) {
  if (el.hasAttribute("data-prompt-link-href")) {
    const promptHref = (el.getAttribute("data-prompt-link-href") || "").trim();
    if (promptHref) return promptHref;
  }
  if (el.tagName === "A") {
    return (el.getAttribute("href") || "").trim();
  }
  if (el.hasAttribute("data-markdown-copy-text")) {
    const copyText = (el.getAttribute("data-markdown-copy-text") || "").trim();
    if (copyText) return copyText;
  }
  return (el.textContent || "").trim();
}

function isNativeInteractiveFileNode(el) {
  if (el.matches?.("[data-file-reference]")) {
    if (el.getAttribute("role") === "button") return true;
    if (el.hasAttribute("data-inline-mention-interactive")) {
      const val = (el.getAttribute("data-inline-mention-interactive") || "").trim().toLowerCase();
      if (val !== "false") return true;
    }
  }
  if (el.tagName === "CODE" && Boolean(el.querySelector('button, [role="button"], a[href]'))) {
    return true;
  }
  return false;
}

function findEnclosingTurn(el, fallbackRoot) {
  return el.closest(TURN_CONTAINER_SELECTOR) || fallbackRoot;
}

function deduplicateOuterElements(elements) {
  if (elements.length <= 1) return elements;
  const set = new Set(elements);
  return elements.filter((node) => {
    let parent = node.parentElement;
    while (parent) {
      if (set.has(parent)) return false;
      parent = parent.parentElement;
    }
    return true;
  });
}

function isBrowserMac(doc) {
  const nav = doc.defaultView?.navigator;
  return Boolean(nav && /mac/iu.test(nav.platform || nav.userAgent || ""));
}

export function createConversationEnhancer(doc, adapter) {
  let disposed = false;
  let settings = normalizeSettings({});
  let platformInfo = {
    platform: isBrowserMac(doc) ? "darwin" : "linux",
    quickLookSupported: isBrowserMac(doc),
    editors: { cursor: false, vscode: false },
  };

  let scanTimer;
  let maxWaitTimer;
  let scanGeneration = 0;
  let scanning = false;
  let rescanRequested = false;
  let retryAttempts = 0;
  let lastThreadId = null;
  let overlay = null;

  const elementMeta = new WeakMap();
  let attemptedText = new WeakMap();
  const markedElements = new Set();
  const proseAnchorCache = new WeakMap();

  const diag = {
    version: EXTENSION_VERSION,
    surface: adapter.target,
    scans: 0,
    lastCandidates: 0,
    markedCount: 0,
    lastBatchMs: 0,
    lastThreadId: null,
    lastIsRemote: true,
    lastError: null,
  };

  function publishDiag(errorLabel) {
    diag.markedCount = markedElements.size;
    if (errorLabel !== undefined) diag.lastError = errorLabel;
    try {
      const win = doc.defaultView;
      if (win) win.__cqoDiag = { ...diag };
    } catch {
      // Ignore safely
    }
  }

  function safeUnmarkAll(el, { clearAttempt = true } = {}) {
    try {
      adapter.unmark(el, "link");
      adapter.unmark(el, "guarded");
      adapter.unmark(el, "native");
      for (const cat of CATEGORY_MARKERS) {
        adapter.unmark(el, `kind-${cat}`);
      }
    } catch {
      // Ignore safely if element or adapter is already tearing down
    }
    markedElements.delete(el);
    elementMeta.delete(el);
    if (clearAttempt) {
      attemptedText.delete(el);
    }
    overlay?.clearHoverIfTarget?.(el);
  }

  function clearAllMarks() {
    for (const el of [...markedElements]) {
      safeUnmarkAll(el);
    }
    markedElements.clear();
    publishDiag();
  }

  function pruneDisconnectedMarks() {
    for (const el of [...markedElements]) {
      if (!el.isConnected || el.closest('[data-streaming="true"]')) {
        // Always call adapter.unmark so the host API releases its strong Map reference,
        // and clear attemptedText so post-streaming nodes with unchanged text re-mark cleanly.
        safeUnmarkAll(el, { clearAttempt: true });
      }
    }
  }

  function applyMark(el, resolved, meta) {
    if (disposed || !el.isConnected) return;
    safeUnmarkAll(el, { clearAttempt: false });
    try {
      adapter.mark(el, "link");
      const category = CATEGORY_MARKERS.includes(resolved.category) ? resolved.category : "file";
      adapter.mark(el, `kind-${category}`);
      if (resolved.isExecutable && settings.safeExecutableGuard) {
        adapter.mark(el, "guarded");
      }
      if (meta.hasNativeOpener) {
        adapter.mark(el, "native");
      }
      markedElements.add(el);
      elementMeta.set(el, {
        ...meta,
        el,
        resolved,
      });
    } catch (err) {
      publishDiag(err instanceof Error ? err.message : "mark failed");
    }
  }

  function collectTurnImageEntries(targetEntry) {
    const turn = targetEntry.turnEl;
    const rawEntries = [];
    for (const el of markedElements) {
      if (!el.isConnected) continue;
      const meta = elementMeta.get(el);
      if (!meta || !meta.resolved?.isImage || !meta.resolved?.resolvedPath) continue;
      if (turn && meta.turnEl !== turn) continue;
      rawEntries.push(meta);
    }
    // Sort strictly in real DOM document order (not Set insertion order)
    rawEntries.sort((a, b) => {
      if (a.el === b.el) return 0;
      const pos = a.el.compareDocumentPosition(b.el);
      if (pos & 4) return -1; // DOCUMENT_POSITION_FOLLOWING
      if (pos & 2) return 1; // DOCUMENT_POSITION_PRECEDING
      return 0;
    });

    const entries = [];
    const seenPaths = new Set();
    for (const meta of rawEntries) {
      if (seenPaths.has(meta.resolved.resolvedPath)) continue;
      seenPaths.add(meta.resolved.resolvedPath);
      entries.push(meta);
    }
    if (!entries.length && targetEntry.resolved?.isImage) {
      entries.push(targetEntry);
    }
    return entries;
  }

  async function runOpenAction(entry, explicitAction) {
    if (disposed || !entry?.resolved) return;
    const info = entry.resolved;
    const t = getLabels(adapter.getLocale());

    if (info.kind === "url") {
      // Remote CH Web clients open http(s) URLs in their own browser instead of the host machine
      if (adapter.isLoopbackClient === false) {
        try {
          const win = doc.defaultView;
          if (win && typeof win.open === "function") {
            win.open(info.url, "_blank", "noopener,noreferrer");
            return;
          }
        } catch (err) {
          publishDiag(err instanceof Error ? err.message : "open url failed");
          overlay.showToast(t.openFailed, true);
          return;
        }
      }
      try {
        await withClientTimeout(
          adapter.invokeBackend("openTarget", {
            kind: "url",
            target: info.url,
            action: "browser",
          }),
          CLIENT_RPC_TIMEOUT_MS,
        );
      } catch (err) {
        publishDiag(err instanceof Error ? err.message : "open url failed");
        overlay.showToast(t.openFailed, true);
      }
      return;
    }

    if (adapter.isLoopbackClient === false) {
      if (info.isImage) {
        openLightboxForEntry(entry);
      } else {
        overlay.showToast(t.remoteClientNotice);
      }
      return;
    }

    let action = explicitAction;
    if (!action) {
      if (info.kind === "dir" && !info.isExecutable) {
        action = "system";
      } else if (info.isImage) {
        if (settings.imageClickAction === "lightbox") {
          openLightboxForEntry(entry);
          return;
        }
        action = settings.imageClickAction;
      } else if (
        info.isCode &&
        settings.codeFileEditor !== "system" &&
        settings.defaultFileAction === "system"
      ) {
        action = "editor";
      } else {
        action = settings.defaultFileAction;
      }
    }

    if (action === "lightbox" && info.isImage) {
      openLightboxForEntry(entry);
      return;
    }

    try {
      const res = await withClientTimeout(
        adapter.invokeBackend("openTarget", {
          kind: info.kind,
          target: info.resolvedPath,
          action,
          clientIsLoopback: adapter.isLoopbackClient !== false,
          ...(info.line !== undefined ? { line: info.line } : {}),
          ...(info.col !== undefined ? { col: info.col } : {}),
        }),
        CLIENT_RPC_TIMEOUT_MS,
      );
      if (res && res.guarded) {
        overlay.showToast(
          res.effectiveAction === "editor" ? t.guardedEditorNotice : t.guardedNotice,
        );
      }
    } catch (err) {
      publishDiag(err instanceof Error ? err.message : "open target failed");
      overlay.showToast(t.openFailed, true);
    }
  }

  function openLightboxForEntry(entry) {
    if (disposed || !entry?.resolved?.isImage) return;
    const gallery = collectTurnImageEntries(entry);
    const idx = Math.max(
      0,
      gallery.findIndex((item) => item.resolved?.resolvedPath === entry.resolved.resolvedPath),
    );
    overlay.openLightbox(gallery, idx, platformInfo);
  }

  overlay = createOverlayUI(doc, adapter, {
    open(entry, action) {
      void runOpenAction(entry, action);
    },
    openLightbox(entry) {
      openLightboxForEntry(entry);
    },
    getPlatformInfo() {
      return platformInfo;
    },
  });

  function collectAnchorsAndCandidates(roots, context) {
    // Keep ALL discovered anchors in order first, then slice the MOST RECENT 32
    const allAnchors = [];
    const anchorIndexByValue = new Map();
    const rawPending = [];

    const registerAnchor = (rawPath) => {
      if (!rawPath) return -1;
      const existing = anchorIndexByValue.get(rawPath);
      if (existing !== undefined) return existing;
      const idx = allAnchors.length;
      allAnchors.push(rawPath);
      anchorIndexByValue.set(rawPath, idx);
      return idx;
    };

    const conversationAnchorIndices = [];
    const outerRoots = deduplicateOuterElements(roots.filter((r) => r && r.isConnected));

    for (const root of outerRoots) {
      const rawTurns = [...root.querySelectorAll(TURN_CONTAINER_SELECTOR)];
      const turnList = rawTurns.length > 0 ? deduplicateOuterElements(rawTurns) : [root];

      for (const turn of turnList) {
        if (!turn.isConnected || isHiddenByAncestor(turn) || turn.closest('[data-streaming="true"]')) {
          continue;
        }

        const turnText = turn.textContent || "";
        const fp = textFingerprint(turnText);
        const cachedProse = proseAnchorCache.get(turn);
        let proseAnchors;
        if (cachedProse && cachedProse.fp === fp) {
          proseAnchors = cachedProse.anchors;
        } else {
          proseAnchors = extractAnchorPathsFromProse(turnText);
          proseAnchorCache.set(turn, { fp, anchors: proseAnchors });
        }

        const seenPrecedingIndices = [...conversationAnchorIndices];
        for (const p of proseAnchors) {
          const idx = registerAnchor(p);
          if (idx >= 0) {
            if (!seenPrecedingIndices.includes(idx)) seenPrecedingIndices.push(idx);
            if (!conversationAnchorIndices.includes(idx)) conversationAnchorIndices.push(idx);
          }
        }

        const rawNodes = [...turn.querySelectorAll(CANDIDATE_SELECTOR)];
        const acceptedNodes = new Set();
        const hasAcceptedAncestor = (node) => {
          let parent = node.parentElement;
          while (parent && parent !== turn) {
            if (acceptedNodes.has(parent)) return true;
            parent = parent.parentElement;
          }
          return false;
        };

        for (const el of rawNodes) {
          if (hasAcceptedAncestor(el)) {
            if (markedElements.has(el)) safeUnmarkAll(el);
            continue;
          }
          if (isEditableOrIgnored(el)) continue;

          const rawText = getCandidateRawText(el);
          if (!rawText) {
            if (markedElements.has(el)) safeUnmarkAll(el);
            continue;
          }

          const parsed = parseCandidate(rawText, {
            resolveBareFilenames: settings.resolveBareFilenames,
          });
          if (!parsed) {
            if (markedElements.has(el)) safeUnmarkAll(el);
            continue;
          }

          // Fail-closed remote guard: never resolve or open local files when thread is remote or unknown
          if (context.isRemote && parsed.kind === "path") {
            if (markedElements.has(el)) safeUnmarkAll(el);
            continue;
          }

          if (parsed.kind === "path" && parsed.isAnchorCandidate) {
            const idx = registerAnchor(parsed.rawPath);
            if (idx >= 0) {
              if (!seenPrecedingIndices.includes(idx)) seenPrecedingIndices.push(idx);
              if (!conversationAnchorIndices.includes(idx)) conversationAnchorIndices.push(idx);
            }
          }

          const hasNativeOpener = isNativeInteractiveFileNode(el);

          // Pure URL candidates need no filesystem stat
          if (parsed.kind === "url") {
            if (el.tagName !== "A" && el.closest("a[href]")) continue;
            acceptedNodes.add(el);
            const prevMeta = elementMeta.get(el);
            if (prevMeta?.rawText === rawText && prevMeta?.resolved?.url === parsed.url) {
              continue;
            }
            applyMark(
              el,
              { kind: "url", category: "url", url: parsed.url },
              {
                rawText,
                turnEl: findEnclosingTurn(el, root),
                hasNativeOpener,
                threadId: context.threadId,
              },
            );
            continue;
          }

          acceptedNodes.add(el);
          rawPending.push({
            el,
            rawText,
            turnEl: findEnclosingTurn(el, root),
            hasNativeOpener,
            precedingFullIndices: seenPrecedingIndices.slice(-8),
          });
        }
      }
    }

    // Sliding window: retain the MOST RECENT 32 anchors
    const anchorOffset = Math.max(0, allAnchors.length - MAX_CONVERSATION_ANCHORS);
    const anchors = allAnchors.slice(anchorOffset);
    const anchorSig = anchors.join("\n");
    const contextKey = `${context.threadId || ""}|${context.cwd || ""}|${settings.resolveBareFilenames}|${settings.extraSearchRoots}`;

    const pendingItems = [];
    const elementById = new Map();
    let itemSeq = 0;

    for (const candidate of rawPending) {
      const prevAttempt = attemptedText.get(candidate.el);
      if (
        prevAttempt &&
        prevAttempt.rawText === candidate.rawText &&
        prevAttempt.contextKey === contextKey &&
        prevAttempt.anchorSig === anchorSig
      ) {
        // Keep safeExecutableGuard attribute synced if settings toggled
        const meta = elementMeta.get(candidate.el);
        if (meta?.resolved) {
          try {
            if (meta.resolved.isExecutable && settings.safeExecutableGuard) {
              adapter.mark(candidate.el, "guarded");
            } else {
              adapter.unmark(candidate.el, "guarded");
            }
          } catch {
            // Ignore
          }
        }
        continue;
      }

      // If text changed on a recycled React node, clear any stale mark immediately before re-resolving
      if (markedElements.has(candidate.el)) {
        const prevMeta = elementMeta.get(candidate.el);
        if (prevMeta && prevMeta.rawText !== candidate.rawText) {
          safeUnmarkAll(candidate.el);
        }
      }

      const id = `i${++itemSeq}`;
      const remappedIndices = candidate.precedingFullIndices
        .map((idx) => idx - anchorOffset)
        .filter((idx) => idx >= 0 && idx < anchors.length);

      elementById.set(id, {
        ...candidate,
        contextKey,
        anchorSig,
      });
      pendingItems.push({
        id,
        text: candidate.rawText,
        precedingAnchorIndices: remappedIndices,
      });
    }

    return { anchors, pendingItems, elementById };
  }

  async function performScan() {
    if (disposed) return;
    if (scanning) {
      rescanRequested = true;
      return;
    }
    scanning = true;
    clearTimeout(scanTimer);
    clearTimeout(maxWaitTimer);
    scanTimer = undefined;
    maxWaitTimer = undefined;
    const generation = ++scanGeneration;
    diag.scans += 1;

    try {
      pruneDisconnectedMarks();
      const context = adapter.getActiveContext();
      diag.lastThreadId = context.threadId;
      diag.lastIsRemote = context.isRemote;

      if (context.threadId !== lastThreadId) {
        lastThreadId = context.threadId;
        retryAttempts = 0;
        clearAllMarks();
        attemptedText = new WeakMap();
      }

      const roots = adapter.getConversationRoots();
      if (!roots.length) {
        diag.lastCandidates = 0;
        publishDiag();
        return;
      }

      const { anchors, pendingItems, elementById } = collectAnchorsAndCandidates(roots, context);
      diag.lastCandidates = pendingItems.length;
      if (!pendingItems.length) {
        retryAttempts = 0;
        publishDiag();
        return;
      }

      let hadUnprocessed = false;
      for (let offset = 0; offset < pendingItems.length; offset += MAX_BATCH_SIZE) {
        if (disposed || generation !== scanGeneration) return;
        const slice = pendingItems.slice(offset, offset + MAX_BATCH_SIZE);
        let response;
        try {
          response = await withClientTimeout(
            adapter.invokeBackend("resolveBatch", {
              threadId: context.threadId,
              cwd: context.cwd,
              anchors,
              items: slice,
            }),
            CLIENT_RPC_TIMEOUT_MS,
          );
        } catch (err) {
          publishDiag(err instanceof Error ? err.message : "resolveBatch failed");
          return;
        }
        if (disposed || generation !== scanGeneration) return;

        // Guard against late async responses after switching threads
        const latestContext = adapter.getActiveContext();
        if (latestContext.threadId !== context.threadId || latestContext.isRemote) {
          return;
        }

        diag.lastBatchMs = typeof response?.elapsedMs === "number" ? response.elapsedMs : 0;
        const results = response && typeof response.results === "object" ? response.results : {};
        const processedSet = Array.isArray(response?.processedIds)
          ? new Set(response.processedIds)
          : new Set(Object.keys(results));
        if (processedSet.size < slice.length) {
          hadUnprocessed = true;
        }

        for (const item of slice) {
          if (!processedSet.has(item.id)) continue; // Timed out / unbudgeted: do NOT cache as missing
          const entry = elementById.get(item.id);
          if (!entry || !entry.el.isConnected) continue;
          // Guard against React reusing the same DOM node for different text while RPC was in-flight
          if (getCandidateRawText(entry.el) !== entry.rawText) {
            if (markedElements.has(entry.el)) safeUnmarkAll(entry.el);
            continue;
          }

          const resolved = results[item.id];
          if (resolved) {
            applyMark(entry.el, resolved, {
              rawText: entry.rawText,
              turnEl: entry.turnEl,
              hasNativeOpener: entry.hasNativeOpener,
              threadId: context.threadId,
            });
          } else if (markedElements.has(entry.el)) {
            safeUnmarkAll(entry.el, { clearAttempt: false });
          }
          attemptedText.set(entry.el, {
            rawText: entry.rawText,
            contextKey: entry.contextKey,
            anchorSig: entry.anchorSig,
          });
        }
      }
      if (hadUnprocessed) {
        if (retryAttempts < MAX_UNPROCESSED_RETRIES) {
          retryAttempts += 1;
          scheduleScan(UNPROCESSED_RETRY_MS);
        }
      } else {
        retryAttempts = 0;
      }
      publishDiag(null);
    } catch (err) {
      publishDiag(err instanceof Error ? err.message : "scan error");
    } finally {
      scanning = false;
      if (rescanRequested && !disposed) {
        rescanRequested = false;
        scheduleScan();
      }
    }
  }

  function scheduleScan(delay = SCAN_DEBOUNCE_MS) {
    if (disposed) return;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      void performScan();
    }, delay);
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = undefined;
        void performScan();
      }, Math.max(SCAN_MAX_WAIT_MS, delay));
    }
  }

  function findMarkedElement(target) {
    if (!target) return null;
    const start = target.nodeType === 1 ? target : target.parentElement;
    if (!start || overlay.isOverlayEvent(start)) return null;
    let cur = start;
    while (cur && cur !== doc.body && cur !== doc.documentElement) {
      if (elementMeta.has(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function getValidatedEntry(el) {
    const entry = elementMeta.get(el);
    if (!entry?.resolved) return null;
    if (getCandidateRawText(el) !== entry.rawText) {
      safeUnmarkAll(el);
      return null;
    }
    if (entry.resolved.kind !== "url") {
      const curCtx = adapter.getActiveContext();
      if (curCtx.isRemote || curCtx.threadId !== entry.threadId) {
        safeUnmarkAll(el);
        overlay.hideHoverCard();
        scheduleScan(30);
        return null;
      }
    }
    return entry;
  }

  function handleClick(event) {
    try {
      if (disposed || event.button !== 0) return;
      const el = findMarkedElement(event.target);
      if (!el) return;
      const entry = getValidatedEntry(el);
      if (!entry) return;

      // Preserve drag-to-copy text selection
      const selection = doc.defaultView?.getSelection?.();
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
        return;
      }

      const browserMac = isBrowserMac(doc);
      const revealModifier = browserMac ? event.metaKey : event.ctrlKey;
      const quickLookModifier = event.altKey;

      // Preserve native left-click on built-in interactive file buttons for non-images,
      // while still supporting modifier keys, right-click menu, hover preview & image lightbox
      if (
        entry.hasNativeOpener &&
        !revealModifier &&
        !quickLookModifier &&
        !(entry.resolved.isImage && settings.imageClickAction === "lightbox")
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      overlay.hideHoverCard();
      overlay.closeContextMenu(false);

      if (revealModifier && entry.resolved.kind !== "url") {
        void runOpenAction(entry, "reveal");
      } else if (quickLookModifier && entry.resolved.kind !== "url") {
        void runOpenAction(entry, "quicklook");
      } else {
        void runOpenAction(entry, null);
      }
    } catch (err) {
      publishDiag(err instanceof Error ? err.message : "click error");
    }
  }

  function handleKeyDown(event) {
    try {
      if (disposed || event.isComposing || event.key !== "Enter") return;
      const el = findMarkedElement(event.target);
      if (!el) return;
      const entry = getValidatedEntry(el);
      if (!entry) return;

      const browserMac = isBrowserMac(doc);
      const revealModifier = browserMac ? event.metaKey : event.ctrlKey;
      const quickLookModifier = event.altKey;

      if (
        entry.hasNativeOpener &&
        !revealModifier &&
        !quickLookModifier &&
        !(entry.resolved.isImage && settings.imageClickAction === "lightbox")
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      overlay.hideHoverCard();
      overlay.closeContextMenu(false);

      if (revealModifier && entry.resolved.kind !== "url") {
        void runOpenAction(entry, "reveal");
      } else if (quickLookModifier && entry.resolved.kind !== "url") {
        void runOpenAction(entry, "quicklook");
      } else {
        void runOpenAction(entry, null);
      }
    } catch (err) {
      publishDiag(err instanceof Error ? err.message : "keydown error");
    }
  }

  function handleContextMenu(event) {
    try {
      if (disposed) return;
      const el = findMarkedElement(event.target);
      if (!el) return;
      const entry = getValidatedEntry(el);
      if (!entry) return;
      event.preventDefault();
      event.stopPropagation();
      overlay.openContextMenu(event.clientX, event.clientY, entry, settings, platformInfo);
    } catch (err) {
      publishDiag(err instanceof Error ? err.message : "contextmenu error");
    }
  }

  function handlePointerOver(event) {
    try {
      if (disposed) return;
      const el = findMarkedElement(event.target);
      if (!el) {
        if (!overlay.isOverlayEvent(event.target)) {
          overlay.hideHoverCard();
        }
        return;
      }
      const entry = getValidatedEntry(el);
      if (!entry) return;
      overlay.scheduleHoverCard(el, entry, settings, platformInfo);
    } catch {
      // Ignore safely
    }
  }

  function handlePointerOut(event) {
    try {
      if (disposed) return;
      const el = findMarkedElement(event.target);
      if (!el) return;
      const related = event.relatedTarget;
      if (related && el.contains(related)) return;
      overlay.hideHoverCard();
    } catch {
      // Ignore safely
    }
  }

  doc.addEventListener("click", handleClick, true);
  doc.addEventListener("keydown", handleKeyDown, true);
  doc.addEventListener("contextmenu", handleContextMenu, true);
  doc.addEventListener("pointerover", handlePointerOver, true);
  doc.addEventListener("pointerout", handlePointerOut, true);

  const MutationObserverCtor = doc.defaultView?.MutationObserver || globalThis.MutationObserver;
  let observer = null;
  if (MutationObserverCtor && doc.body) {
    observer = new MutationObserverCtor((mutations) => {
      try {
        for (const m of mutations) {
          if (m.target && overlay.isOverlayEvent(m.target)) continue;
          if (m.type === "childList" || m.type === "characterData") {
            scheduleScan();
            return;
          }
          if (
            m.type === "attributes" &&
            (m.attributeName === "data-streaming" ||
              m.attributeName === "data-above-composer-conversation-id" ||
              m.attributeName === "data-app-action-sidebar-thread-active" ||
              m.attributeName === "hidden" ||
              m.attributeName === "aria-hidden")
          ) {
            scheduleScan(80);
            return;
          }
        }
      } catch {
        // Ignore safely
      }
    });
    observer.observe(doc.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-streaming",
        "data-above-composer-conversation-id",
        "data-app-action-sidebar-thread-active",
        "hidden",
        "aria-hidden",
      ],
    });
  }

  const stopContextWatch = adapter.onContextChange(() => {
    try {
      scanGeneration += 1;
      retryAttempts = 0;
      overlay.hideHoverCard();
      overlay.closeContextMenu(false);
      overlay.closeLightbox();
      const next = adapter.getActiveContext();
      if (next.threadId !== lastThreadId || next.isRemote) {
        lastThreadId = next.threadId;
        clearAllMarks();
        attemptedText = new WeakMap();
      }
      scheduleScan(60);
    } catch {
      // Ignore
    }
  });

  const stopSettingsWatch = adapter.onSettingsChange((nextRaw) => {
    try {
      settings = normalizeSettings(nextRaw);
      retryAttempts = 0;
      attemptedText = new WeakMap();
      scheduleScan(60);
    } catch {
      // Ignore
    }
  });

  // Initial settings + platform health bootstrap (non-blocking)
  void Promise.all([
    withClientTimeout(adapter.getSettings(), CLIENT_RPC_TIMEOUT_MS)
      .then((raw) => {
        if (disposed) return;
        settings = normalizeSettings(raw);
      })
      .catch(() => undefined),
    withClientTimeout(adapter.invokeBackend("health"), CLIENT_RPC_TIMEOUT_MS)
      .then((health) => {
        if (disposed || !health || typeof health !== "object") return;
        platformInfo = {
          platform: typeof health.platform === "string" ? health.platform : platformInfo.platform,
          quickLookSupported: Boolean(health.quickLookSupported),
          editors: {
            cursor: Boolean(health.editors?.cursor),
            vscode: Boolean(health.editors?.vscode),
          },
        };
      })
      .catch(() => undefined),
  ]).finally(() => {
    if (!disposed) scheduleScan(60);
  });

  publishDiag(null);

  return {
    triggerScan() {
      return performScan();
    },
    dispose() {
      disposed = true;
      scanGeneration += 1;
      clearTimeout(scanTimer);
      clearTimeout(maxWaitTimer);
      observer?.disconnect();
      observer = null;
      try {
        stopContextWatch?.();
      } catch {
        // Ignore
      }
      try {
        stopSettingsWatch?.();
      } catch {
        // Ignore
      }
      doc.removeEventListener("click", handleClick, true);
      doc.removeEventListener("keydown", handleKeyDown, true);
      doc.removeEventListener("contextmenu", handleContextMenu, true);
      doc.removeEventListener("pointerover", handlePointerOver, true);
      doc.removeEventListener("pointerout", handlePointerOut, true);
      clearAllMarks();
      overlay.dispose();
      try {
        const win = doc.defaultView;
        if (win && "__cqoDiag" in win) delete win.__cqoDiag;
      } catch {
        // Ignore
      }
    },
  };
}
