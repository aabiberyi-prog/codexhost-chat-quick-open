import { createConversationEnhancer } from "../shared/dom-enhancer.mjs";

function detectLocale(doc) {
  const lang = doc.documentElement?.lang?.trim() || doc.defaultView?.navigator?.language || "";
  return /^zh\b/iu.test(lang) ? "zh-CN" : "en";
}

/**
 * Detect active color scheme in CH Web (`body[data-ds-dark-theme]` and `html { color-scheme }`,
 * per `ui-layout/src/client/theme-presenter.ts`).
 */
function detectColorScheme(doc) {
  if (doc.body?.hasAttribute?.("data-ds-dark-theme")) return "dark";
  const root = doc.documentElement;
  const inlineScheme = (root?.style?.colorScheme || "").toLowerCase();
  if (inlineScheme === "dark") return "dark";
  if (inlineScheme === "light") return "light";

  const sourceAttr = (root?.getAttribute?.("data-ds-theme-source") || "").toLowerCase();
  if (sourceAttr === "dark") return "dark";
  if (sourceAttr === "light") return "light";

  const attr = (
    root?.getAttribute?.("data-theme") ||
    root?.getAttribute?.("data-color-scheme") ||
    doc.body?.getAttribute?.("data-theme") ||
    ""
  ).toLowerCase();
  const cls = `${root?.className || ""} ${doc.body?.className || ""}`.toLowerCase();
  if (attr.includes("dark") || /\bdark\b/u.test(cls)) return "dark";
  if (attr.includes("light") || /\blight\b/u.test(cls)) return "light";

  try {
    const computedScheme = doc.defaultView?.getComputedStyle?.(root)?.colorScheme || "";
    if (computedScheme.toLowerCase() === "dark") return "dark";
    if (computedScheme.toLowerCase() === "light") return "light";
    if (doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
      return "dark";
    }
  } catch {
    // Ignore
  }
  return "light";
}

function isLoopbackWebClient(doc) {
  try {
    const loc = doc.defaultView?.location;
    if (!loc) return false;
    const proto = (loc.protocol || "").toLowerCase();
    // Standalone Desktop Shell (tauri:/app:) is local
    if (proto === "tauri:" || proto === "app:") return true;
    if (proto !== "http:" && proto !== "https:") return false;
    const host = (loc.hostname || "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export async function activate(api) {
  const doc = document;
  const loopback = isLoopbackWebClient(doc);

  const adapter = {
    target: "web",
    isLoopbackClient: loopback,
    signal: api.signal,
    getLocale: () => detectLocale(doc),
    getColorScheme: () => detectColorScheme(doc),
    getConversationRoots() {
      const region = doc.querySelector('[data-cx-region="conversation"]');
      return region ? [region] : [];
    },
    getActiveContext() {
      try {
        const session = api.session?.getActive?.();
        // Fail-closed: when no active session exists (or on global panels), disallow local file resolution
        if (!session || !session.id) {
          return { threadId: null, cwd: null, isRemote: true };
        }
        return {
          threadId: session.id,
          cwd: session.cwd || null,
          isRemote: Boolean(session.isRemote),
        };
      } catch {
        return { threadId: null, cwd: null, isRemote: true };
      }
    },
    onContextChange(listener) {
      try {
        return api.session?.onChange?.(() => listener()) || (() => {});
      } catch {
        return () => {};
      }
    },
    mark(el, name) {
      api.dom.mark(el, name);
    },
    unmark(el, name) {
      api.dom.unmark(el, name);
    },
    mountOverlay() {
      const mounted = api.dom.mount("app", "append") || api.dom.mount(doc.body, "append");
      if (mounted) return mounted;
      const fallback = doc.createElement("div");
      doc.body.append(fallback);
      const cleanup = () => fallback.remove();
      try {
        api.track(cleanup);
      } catch {
        // Ignore if already unloading
      }
      return {
        container: fallback,
        dispose: cleanup,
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
    enhancer.dispose();
  };
}
