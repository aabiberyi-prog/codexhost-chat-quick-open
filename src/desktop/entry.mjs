import { createConversationEnhancer } from "../shared/dom-enhancer.mjs";

const COMPOSER_THREAD_ATTR = "data-above-composer-conversation-id";
const ACTIVE_ROW_ATTR = "data-app-action-sidebar-thread-active";
const CONVERSATION_SELECTORS = [
  ".thread-scroll-container",
  "[data-turn-key]",
  "[data-local-conversation-item-target-ids]",
];

function detectLocale(doc) {
  const lang = doc.documentElement?.lang?.trim() || doc.defaultView?.navigator?.language || "";
  return /^zh\b/iu.test(lang) ? "zh-CN" : "en";
}

function detectColorScheme(doc) {
  const root = doc.documentElement;
  const cls = `${root?.className || ""} ${doc.body?.className || ""}`.toLowerCase();
  const attr = (
    root?.getAttribute("data-theme") ||
    root?.getAttribute("data-color-scheme") ||
    doc.body?.getAttribute("data-theme") ||
    ""
  ).toLowerCase();
  if (attr.includes("dark") || /\bdark\b/u.test(cls)) return "dark";
  if (attr.includes("light") || /\blight\b/u.test(cls)) return "light";
  try {
    if (doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
      return "dark";
    }
  } catch {
    // Ignore
  }
  return "light";
}

function isElementVisible(doc, el) {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const win = doc.defaultView;
  try {
    const style = win?.getComputedStyle?.(el);
    if (
      style &&
      (style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse")
    ) {
      return false;
    }
  } catch {
    // Ignore
  }
  // In real Chromium layout, hidden cached panes have 0 client rects; in jsdom all elements return 0 rects.
  if (typeof el.getClientRects === "function") {
    const bodyHasLayout = (doc.body?.getClientRects?.().length ?? 0) > 0;
    if (bodyHasLayout && el.getClientRects().length === 0) return false;
  }
  return true;
}

/**
 * Codex Desktop's `[data-above-composer-conversation-id]` portal anchor frequently has
 * 0 client rects of its own even when its enclosing composer container is visible.
 * Walk ancestors to verify no ancestor hides the pane while accepting non-zero rects
 * on the portal or its immediate enclosing composer container (up to 3 levels above).
 */
function isPortalContainerVisible(doc, portal) {
  if (!portal || !portal.isConnected) return false;
  if (portal.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const win = doc.defaultView;
  const bodyHasLayout = (doc.body?.getClientRects?.().length ?? 0) > 0;
  let hasVisibleRect = !bodyHasLayout;
  let cur = portal;
  let depth = 0;
  while (cur && cur !== doc.body && cur !== doc.documentElement) {
    try {
      const style = win?.getComputedStyle?.(cur);
      if (
        style &&
        (style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse")
      ) {
        return false;
      }
    } catch {
      // Ignore
    }
    if (
      depth < 4 &&
      bodyHasLayout &&
      typeof cur.getClientRects === "function" &&
      cur.getClientRects().length > 0
    ) {
      hasVisibleRect = true;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return hasVisibleRect;
}

define({
  activate(api) {
    const doc = document;
    const threadLocalMap = new Map();
    let latestRows = [];
    let localTreeIds = new Set();
    let treeTruncated = false;
    let sidebarHasRemoteRows = false;
    let sidebarObserved = false;
    let treeObserved = false;
    const contextListeners = new Set();

    const notifyContext = () => {
      for (const listener of [...contextListeners]) {
        try {
          listener();
        } catch {
          // Isolate subscriber errors
        }
      }
    };

    const stopRows = api.sidebar.observeRows((rows) => {
      try {
        sidebarObserved = true;
        latestRows = Array.isArray(rows) ? rows : [];
        threadLocalMap.clear();
        sidebarHasRemoteRows = false;
        for (const row of latestRows) {
          if (row?.threadId) {
            const isLocal = Boolean(row.isLocal);
            threadLocalMap.set(row.threadId, isLocal);
            if (!isLocal) sidebarHasRemoteRows = true;
          }
        }
        notifyContext();
      } catch {
        // Ignore safely
      }
    });

    let stopTree = null;
    try {
      if (typeof api.threads?.watchTree === "function") {
        stopTree = api.threads.watchTree((snapshot) => {
          try {
            treeObserved = true;
            treeTruncated = Boolean(snapshot?.truncated);
            const nextIds = new Set(Object.keys(snapshot?.nodes || {}));
            localTreeIds = nextIds;
            notifyContext();
          } catch {
            // Ignore safely
          }
        });
      }
    } catch {
      // Older or restricted host without watchTree
    }

    /**
     * Read the live active sidebar row directly from the DOM because CodexHost's
     * `observeRows` deduplicates by row identity and may not re-fire when only
     * `data-app-action-sidebar-thread-active` flips between rows.
     */
    function readLiveActiveSidebarThreadId() {
      for (const row of latestRows) {
        if (!row?.threadId || !row.element?.isConnected) continue;
        if (row.element.getAttribute?.(ACTIVE_ROW_ATTR) === "true") {
          return row.threadId;
        }
      }
      const activeEl = doc.querySelector(`[${ACTIVE_ROW_ATTR}="true"]`);
      if (activeEl) {
        for (const row of latestRows) {
          if (
            row?.threadId &&
            row.element?.isConnected &&
            (row.element === activeEl || row.element.contains?.(activeEl))
          ) {
            return row.threadId;
          }
        }
        const directId =
          activeEl.getAttribute("data-thread-id") ||
          activeEl.closest?.("[data-thread-id]")?.getAttribute("data-thread-id");
        if (directId?.trim()) return directId.trim();
      }
      return null;
    }

    /**
     * Match CodexHost's own visible-composer detection (multiple cached/prewarmed portals
     * stay connected in Codex Desktop; pick the single visible one, allowing 0-rect portals
     * inside a visible composer container).
     */
    function readActiveThreadId() {
      const portals = [...doc.querySelectorAll(`[${COMPOSER_THREAD_ATTR}]`)];
      if (portals.length > 0) {
        const visible = portals.filter((el) => isPortalContainerVisible(doc, el));
        if (visible.length === 1) {
          const val = visible[0]?.getAttribute(COMPOSER_THREAD_ATTR)?.trim();
          if (val) return val;
        }
      }
      return readLiveActiveSidebarThreadId();
    }

    function isThreadLocal(threadId) {
      if (!threadId) return false; // Fail-closed when active thread is unknown
      if (threadLocalMap.has(threadId)) return Boolean(threadLocalMap.get(threadId));
      if (localTreeIds.has(threadId)) return true;
      // If remote hosts exist in sidebar or a complete local thread tree omits this threadId, fail-closed
      if (sidebarHasRemoteRows) return false;
      if (treeObserved && !treeTruncated) return false;
      // Only trust an unseen thread when sidebar was observed with no remote rows
      // and the local thread tree is unavailable or truncated
      if (!sidebarObserved) return false;
      return true;
    }

    const adapter = {
      target: "desktop",
      isLoopbackClient: true,
      signal: api.signal,
      getLocale: () => detectLocale(doc),
      getColorScheme: () => detectColorScheme(doc),
      getConversationRoots() {
        const scrollContainers = [...doc.querySelectorAll(".thread-scroll-container")].filter(
          (el) => isElementVisible(doc, el),
        );
        if (scrollContainers.length > 0) return scrollContainers;
        const turnFallback = [...doc.querySelectorAll(CONVERSATION_SELECTORS.join(", "))].filter(
          (el) => isElementVisible(doc, el),
        );
        if (turnFallback.length > 0) {
          return turnFallback.filter(
            (node) => !turnFallback.some((other) => other !== node && other.contains(node)),
          );
        }
        const main = doc.querySelector("main");
        return main && isElementVisible(doc, main) ? [main] : [];
      },
      getActiveContext() {
        const threadId = readActiveThreadId();
        return {
          threadId: threadId || null,
          cwd: null,
          isRemote: !isThreadLocal(threadId),
        };
      },
      onContextChange(listener) {
        contextListeners.add(listener);
        return () => {
          contextListeners.delete(listener);
        };
      },
      mark(el, name) {
        api.dom.mark(el, name);
      },
      unmark(el, name) {
        api.dom.unmark(el, name);
      },
      mountOverlay() {
        const container = doc.createElement("div");
        api.dom.mount(container, doc.body, "append");
        return {
          container,
          dispose() {
            container.remove();
          },
        };
      },
      invokeBackend(method, params) {
        return api.backend.invoke(method, params);
      },
      getSettings() {
        return api.storage.get();
      },
      onSettingsChange(listener) {
        return api.storage.onChange(listener);
      },
      track(fn) {
        api.track(fn);
      },
    };

    const enhancer = createConversationEnhancer(doc, adapter);

    return () => {
      try {
        stopRows?.();
      } catch {
        // Ignore
      }
      try {
        stopTree?.();
      } catch {
        // Ignore
      }
      enhancer.dispose();
    };
  },
});
