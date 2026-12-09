import { formatBytes, getLabels } from "./i18n.mjs";
import { createIcon } from "./icons.mjs";

const MAX_CLIENT_THUMB_ENTRIES = 20;
const MAX_CLIENT_THUMB_BYTES = 6 * 1024 * 1024;
const HOVER_DELAY_MS = 220;
const TOAST_DURATION_MS = 2400;

function basenameOf(filePath) {
  if (!filePath) return "";
  const cleaned = filePath.replace(/[/\\]+$/u, "");
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

function getViewportSize(doc) {
  const win = doc.defaultView;
  const vv = win?.visualViewport;
  return {
    vw: Math.round(vv?.width || win?.innerWidth || 1280),
    vh: Math.round(vv?.height || win?.innerHeight || 800),
  };
}

function clampPosition(x, y, width, height, viewportW, viewportH, margin = 10) {
  const left = Math.max(margin, Math.min(x, viewportW - width - margin));
  const top = Math.max(margin, Math.min(y, viewportH - height - margin));
  return { left, top };
}

function isBrowserMac(doc) {
  const nav = doc.defaultView?.navigator;
  return Boolean(nav && /mac/iu.test(nav.platform || nav.userAgent || ""));
}

export function createOverlayUI(doc, adapter, actions) {
  const mount = adapter.mountOverlay("overlay");
  const root = mount.container;
  root.className = "cqo-overlay-root";
  root.setAttribute("data-cqo-surface", adapter.target);

  const thumbCache = new Map(); // key -> { value, bytes }
  let thumbCacheBytes = 0;
  const inFlightPreviews = new Map();
  let disposed = false;

  // Hover preview state
  let hoverTimer;
  let hoverTargetEl = null;
  let hoverCardEl = null;
  let hoverReqToken = 0;

  // Context menu state
  let menuEl = null;
  let menuReturnFocus = null;

  // Lightbox state
  let lightboxEl = null;
  let lightboxItems = [];
  let lightboxIndex = 0;
  let lightboxZoomed = false;
  let lightboxReqToken = 0;
  let lightboxReturnFocus = null;

  // Toast state
  let toastEl = null;
  let toastTimer;

  function syncTheme() {
    if (disposed) return;
    try {
      const scheme = adapter.getColorScheme();
      root.setAttribute("data-cqo-theme", scheme);
    } catch {
      root.setAttribute("data-cqo-theme", "light");
    }
  }

  function labels() {
    try {
      return getLabels(adapter.getLocale());
    } catch {
      return getLabels("en");
    }
  }

  function rememberThumb(key, value) {
    const bytes = typeof value?.dataUrl === "string" ? value.dataUrl.length : 0;
    if (thumbCache.has(key)) {
      thumbCacheBytes -= thumbCache.get(key).bytes;
      thumbCache.delete(key);
    }
    thumbCache.set(key, { value, bytes });
    thumbCacheBytes += bytes;
    while (
      thumbCache.size > MAX_CLIENT_THUMB_ENTRIES ||
      (thumbCacheBytes > MAX_CLIENT_THUMB_BYTES && thumbCache.size > 1)
    ) {
      const oldest = thumbCache.keys().next().value;
      if (oldest === undefined) break;
      thumbCacheBytes -= thumbCache.get(oldest)?.bytes || 0;
      thumbCache.delete(oldest);
    }
  }

  function fetchPreview(resolved, maxDim) {
    const resolvedPath = resolved?.resolvedPath;
    if (!resolvedPath) return Promise.resolve(null);
    const key = `${resolvedPath}|${resolved.mtimeMs || 0}|${resolved.size || 0}|${maxDim}`;
    const cached = thumbCache.get(key);
    if (cached) return Promise.resolve(cached.value);
    if (inFlightPreviews.has(key)) return inFlightPreviews.get(key);

    const task = adapter
      .invokeBackend("readImagePreview", {
        path: resolvedPath,
        maxDim,
      })
      .then((result) => {
        if (result && typeof result.dataUrl === "string") {
          rememberThumb(key, result);
          return result;
        }
        return null;
      })
      .finally(() => {
        inFlightPreviews.delete(key);
      });

    inFlightPreviews.set(key, task);
    return task;
  }

  async function copyToClipboard(text, successMsg) {
    const t = labels();
    try {
      const win = doc.defaultView;
      if (win?.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(text);
        showToast(successMsg);
        return true;
      }
    } catch {
      // Fall through to execCommand fallback
    }
    try {
      const ta = doc.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      ta.style.pointerEvents = "none";
      root.append(ta);
      ta.select();
      const copied = typeof doc.execCommand === "function" && Boolean(doc.execCommand("copy"));
      ta.remove();
      if (copied) {
        showToast(successMsg);
        return true;
      }
      showToast(t.copyFailed, true);
      return false;
    } catch {
      showToast(t.copyFailed, true);
      return false;
    }
  }

  function showToast(message, isError = false) {
    if (disposed || !message) return;
    syncTheme();
    clearTimeout(toastTimer);
    if (!toastEl) {
      toastEl = doc.createElement("div");
      toastEl.className = "cqo-toast";
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("aria-live", "polite");
      root.append(toastEl);
    }
    toastEl.textContent = message;
    toastEl.classList.toggle("cqo-toast-error", Boolean(isError));
    toastEl.classList.add("cqo-visible");
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.classList.remove("cqo-visible");
    }, TOAST_DURATION_MS);
  }

  function setHoverSuppress(active) {
    try {
      if (active) adapter.mark(doc.documentElement, "hovering");
      else adapter.unmark(doc.documentElement, "hovering");
    } catch {
      // Ignore safely during unload
    }
  }

  function hideHoverCard() {
    clearTimeout(hoverTimer);
    hoverTimer = undefined;
    hoverTargetEl = null;
    hoverReqToken += 1;
    setHoverSuppress(false);
    if (hoverCardEl) {
      hoverCardEl.remove();
      hoverCardEl = null;
    }
  }

  function positionHoverCard(anchorRect, card) {
    const { vw, vh } = getViewportSize(doc);
    const rect = card.getBoundingClientRect();
    const w = Math.max(rect.width || 260, 180);
    const h = Math.max(rect.height || 68, 48);

    let top = anchorRect.top - h - 8;
    if (top < 12) {
      top = anchorRect.bottom + 8;
    }
    const clamped = clampPosition(anchorRect.left, top, w, h, vw, vh, 12);
    card.style.left = `${Math.round(clamped.left)}px`;
    card.style.top = `${Math.round(clamped.top)}px`;
  }

  function buildHoverHint(t, info, settings, platformInfo) {
    const browserMac = isBrowserMac(doc);
    const hostQuickLook = Boolean(platformInfo.quickLookSupported);
    const canLocalOpen = adapter.isLoopbackClient !== false;

    if (info.kind === "url") return t.hintUrl;
    if (!canLocalOpen) {
      return info.isImage ? t.hintImageRemote : t.hintFileRemote;
    }
    if (info.kind === "dir") return t.hintDir;
    if (info.isExecutable && settings.safeExecutableGuard) return t.hintExecutable;
    if (info.isImage) {
      if (!browserMac || !hostQuickLook) {
        return settings.imageClickAction === "lightbox" ? t.hintWinImageLightbox : t.hintWinFile;
      }
      if (settings.imageClickAction === "quicklook") return t.hintImageQuickLook;
      if (settings.imageClickAction === "system") return t.hintImageSystem;
      if (settings.imageClickAction === "reveal") return t.hintImageReveal;
      return t.hintImageLightbox;
    }
    return browserMac && hostQuickLook ? t.hintFile : t.hintWinFile;
  }

  function clearHoverIfTarget(el) {
    if (el && hoverTargetEl === el) {
      hideHoverCard();
    }
  }

  function scheduleHoverCard(el, entry, settings, platformInfo) {
    if (disposed || menuEl || lightboxEl) return;
    if (hoverTargetEl === el) return;
    hideHoverCard();
    hoverTargetEl = el;
    // Immediately suppress host native tooltip (e.g. Codex Desktop dark [role="tooltip"]) at 0ms
    setHoverSuppress(true);
    const token = ++hoverReqToken;

    hoverTimer = setTimeout(() => {
      if (disposed || hoverReqToken !== token) return;
      if (menuEl || lightboxEl || !el.isConnected) {
        hideHoverCard();
        return;
      }
      syncTheme();
      const t = labels();
      const card = doc.createElement("div");
      card.className = "cqo-hover-card";
      card.setAttribute("role", "tooltip");

      const info = entry.resolved;

      let thumbWrap = null;
      if (info.isImage && settings.enableHoverPreview) {
        thumbWrap = doc.createElement("div");
        thumbWrap.className = "cqo-hover-thumb";
        const loading = doc.createElement("span");
        loading.className = "cqo-hover-thumb-loading";
        loading.textContent = t.loadingPreview;
        thumbWrap.append(loading);
        card.append(thumbWrap);
      }

      const header = doc.createElement("div");
      header.className = "cqo-hover-header";
      header.append(createIcon(doc, info.category || "file", 14));

      const title = doc.createElement("span");
      title.className = "cqo-hover-title";
      if (info.kind === "url") {
        title.textContent = info.url;
      } else {
        const name = basenameOf(info.resolvedPath) || info.resolvedPath;
        const lineSuffix =
          info.line !== undefined
            ? `:${info.line}${info.col !== undefined ? `:${info.col}` : ""}`
            : "";
        title.textContent = `${name}${lineSuffix}`;
      }
      header.append(title);

      if (info.kind === "file" && typeof info.size === "number") {
        const meta = doc.createElement("span");
        meta.className = "cqo-hover-size";
        meta.textContent = formatBytes(info.size);
        header.append(meta);
      }
      card.append(header);

      if (info.kind !== "url") {
        const pathEl = doc.createElement("div");
        pathEl.className = "cqo-hover-path";
        pathEl.textContent = info.resolvedPath;
        card.append(pathEl);
      }

      const hint = doc.createElement("div");
      hint.className = "cqo-hover-hint";
      hint.textContent = buildHoverHint(t, info, settings, platformInfo);
      card.append(hint);

      root.append(card);
      hoverCardEl = card;
      positionHoverCard(el.getBoundingClientRect(), card);

      if (thumbWrap && info.resolvedPath) {
        void fetchPreview(info, 480)
          .then((preview) => {
            if (disposed || hoverReqToken !== token || !thumbWrap.isConnected || !el.isConnected) {
              if (!el.isConnected && hoverTargetEl === el) hideHoverCard();
              return;
            }
            if (!preview?.dataUrl) {
              thumbWrap.remove();
              positionHoverCard(el.getBoundingClientRect(), card);
              return;
            }
            const img = doc.createElement("img");
            img.className = "cqo-hover-img";
            img.src = preview.dataUrl;
            img.alt = basenameOf(info.resolvedPath);
            img.addEventListener(
              "load",
              () => {
                if (!disposed && card.isConnected) {
                  positionHoverCard(el.getBoundingClientRect(), card);
                }
              },
              { once: true },
            );
            img.addEventListener(
              "error",
              () => {
                if (!disposed && thumbWrap.isConnected) {
                  thumbWrap.remove();
                  if (card.isConnected) positionHoverCard(el.getBoundingClientRect(), card);
                }
              },
              { once: true },
            );
            thumbWrap.replaceChildren(img);
            positionHoverCard(el.getBoundingClientRect(), card);
          })
          .catch(() => {
            if (!disposed && thumbWrap.isConnected) {
              thumbWrap.remove();
              if (card.isConnected) positionHoverCard(el.getBoundingClientRect(), card);
            }
          });
      }
    }, HOVER_DELAY_MS);
  }

  function closeContextMenu(restoreFocus = false) {
    if (menuEl) {
      menuEl.remove();
      menuEl = null;
    }
    const target = menuReturnFocus;
    menuReturnFocus = null;
    if (restoreFocus && target && target.isConnected && typeof target.focus === "function") {
      try {
        target.focus();
      } catch {
        // Ignore
      }
    }
  }

  function openContextMenu(clientX, clientY, entry, settings, platformInfo) {
    if (disposed) return;
    hideHoverCard();
    closeContextMenu(false);
    syncTheme();

    menuReturnFocus = doc.activeElement;
    const t = labels();
    const info = entry.resolved;
    const hostIsMac = platformInfo.platform === "darwin";
    const browserMac = isBrowserMac(doc);
    const canLocalOpen = adapter.isLoopbackClient !== false;

    const menu = doc.createElement("div");
    menu.className = "cqo-menu";
    menu.setAttribute("role", "menu");

    const menuButtons = [];
    const addItem = ({ icon, label, shortcut, onSelect }) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "cqo-menu-item";
      btn.setAttribute("role", "menuitem");
      btn.append(createIcon(doc, icon, 14));
      const text = doc.createElement("span");
      text.className = "cqo-menu-label";
      text.textContent = label;
      btn.append(text);
      if (shortcut) {
        const kbd = doc.createElement("span");
        kbd.className = "cqo-menu-kbd";
        kbd.textContent = shortcut;
        btn.append(kbd);
      }
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        closeContextMenu(false);
        try {
          onSelect();
        } catch {
          // Swallow safely
        }
      });
      menuButtons.push(btn);
      menu.append(btn);
    };

    const addDivider = () => {
      const hr = doc.createElement("div");
      hr.className = "cqo-menu-divider";
      menu.append(hr);
    };

    const header = doc.createElement("div");
    header.className = "cqo-menu-header";
    header.textContent = info.kind === "url" ? info.url : info.resolvedPath;
    menu.append(header);
    addDivider();

    if (info.kind === "url") {
      addItem({
        icon: "external",
        label: t.openBrowser,
        onSelect: () => actions.open(entry, "browser"),
      });
      addItem({
        icon: "copy",
        label: t.copyUrl,
        onSelect: () => void copyToClipboard(info.url, t.copiedUrl),
      });
    } else if (!canLocalOpen) {
      if (info.isImage) {
        addItem({
          icon: "image",
          label: t.previewImage,
          onSelect: () => actions.openLightbox(entry),
        });
        addDivider();
      }
      addItem({
        icon: "copy",
        label: t.copyPath,
        onSelect: () => void copyToClipboard(info.resolvedPath, t.copiedPath),
      });
    } else if (info.kind === "dir" && !info.isExecutable) {
      addItem({
        icon: "dir",
        label: hostIsMac ? t.openFolder : t.openDefault,
        onSelect: () => actions.open(entry, "system"),
      });
      if (platformInfo.editors?.cursor || platformInfo.editors?.vscode) {
        addItem({
          icon: "code",
          label: t.openEditor,
          onSelect: () => actions.open(entry, "editor"),
        });
      }
      addDivider();
      addItem({
        icon: "copy",
        label: t.copyPath,
        onSelect: () => void copyToClipboard(info.resolvedPath, t.copiedPath),
      });
    } else if (info.isImage) {
      addItem({
        icon: "image",
        label: t.previewImage,
        onSelect: () => actions.openLightbox(entry),
      });
      if (platformInfo.quickLookSupported) {
        addItem({
          icon: "eye",
          label: t.quickLook,
          shortcut: browserMac ? "⌥ Click" : "Alt",
          onSelect: () => actions.open(entry, "quicklook"),
        });
      }
      addItem({
        icon: "external",
        label: t.openDefault,
        onSelect: () => actions.open(entry, "system"),
      });
      addItem({
        icon: "dir",
        label: hostIsMac ? t.revealFinder : t.revealExplorer,
        shortcut: browserMac ? "⌘ Click" : "Ctrl",
        onSelect: () => actions.open(entry, "reveal"),
      });
      addDivider();
      addItem({
        icon: "copy",
        label: t.copyPath,
        onSelect: () => void copyToClipboard(info.resolvedPath, t.copiedPath),
      });
    } else if (info.isExecutable && settings.safeExecutableGuard) {
      addItem({
        icon: "shield",
        label: hostIsMac ? t.revealFinder : t.revealExplorer,
        onSelect: () => actions.open(entry, "reveal"),
      });
      if (platformInfo.editors?.cursor || platformInfo.editors?.vscode) {
        addItem({
          icon: "code",
          label: t.openEditorView,
          onSelect: () => actions.open(entry, "editor"),
        });
      }
      addDivider();
      addItem({
        icon: "copy",
        label: t.copyPath,
        onSelect: () => void copyToClipboard(info.resolvedPath, t.copiedPath),
      });
    } else {
      addItem({
        icon: "external",
        label: t.openDefault,
        onSelect: () => actions.open(entry, "system"),
      });
      if (platformInfo.editors?.cursor || platformInfo.editors?.vscode) {
        addItem({
          icon: "code",
          label: t.openEditor,
          onSelect: () => actions.open(entry, "editor"),
        });
      }
      if (platformInfo.quickLookSupported) {
        addItem({
          icon: "eye",
          label: t.quickLook,
          shortcut: browserMac ? "⌥ Click" : "Alt",
          onSelect: () => actions.open(entry, "quicklook"),
        });
      }
      addItem({
        icon: "dir",
        label: hostIsMac ? t.revealFinder : t.revealExplorer,
        shortcut: browserMac ? "⌘ Click" : "Ctrl",
        onSelect: () => actions.open(entry, "reveal"),
      });
      addDivider();
      addItem({
        icon: "copy",
        label: t.copyPath,
        onSelect: () => void copyToClipboard(info.resolvedPath, t.copiedPath),
      });
    }

    root.append(menu);
    menuEl = menu;
    const { vw, vh } = getViewportSize(doc);
    const rect = menu.getBoundingClientRect();
    const pos = clampPosition(
      clientX,
      clientY,
      rect.width || 240,
      Math.min(rect.height || 180, vh - 20),
      vw,
      vh,
      10,
    );
    menu.style.left = `${Math.round(pos.left)}px`;
    menu.style.top = `${Math.round(pos.top)}px`;
    menuButtons[0]?.focus?.();
  }

  function closeLightbox() {
    lightboxReqToken += 1;
    lightboxItems = [];
    lightboxIndex = 0;
    lightboxZoomed = false;
    if (lightboxEl) {
      lightboxEl.remove();
      lightboxEl = null;
    }
    const target = lightboxReturnFocus;
    lightboxReturnFocus = null;
    if (target && target.isConnected && typeof target.focus === "function") {
      try {
        target.focus();
      } catch {
        // Ignore
      }
    }
  }

  function renderLightboxError(stageEl, item, t) {
    const canLocalOpen = adapter.isLoopbackClient !== false;
    const wrap = doc.createElement("div");
    wrap.className = "cqo-lb-status";
    const msg = doc.createElement("div");
    msg.textContent = t.previewFailed;
    wrap.append(msg);
    if (canLocalOpen) {
      const openBtn = doc.createElement("button");
      openBtn.type = "button";
      openBtn.className = "cqo-lb-fallback-btn";
      openBtn.textContent = t.openDefault;
      openBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        actions.open(item, "system");
      });
      wrap.append(openBtn);
    }
    stageEl.replaceChildren(wrap);
  }

  function renderLightboxCurrent(platformInfo) {
    if (disposed || !lightboxEl || !lightboxItems.length) return;
    const item = lightboxItems[lightboxIndex];
    if (!item) return;
    const t = labels();
    const info = item.resolved;
    const token = ++lightboxReqToken;

    const titleEl = lightboxEl.querySelector(".cqo-lb-title");
    const countEl = lightboxEl.querySelector(".cqo-lb-count");
    const sizeEl = lightboxEl.querySelector(".cqo-lb-size");
    const pathEl = lightboxEl.querySelector(".cqo-lb-path");
    const stageEl = lightboxEl.querySelector(".cqo-lb-stage");
    const prevBtn = lightboxEl.querySelector(".cqo-lb-prev");
    const nextBtn = lightboxEl.querySelector(".cqo-lb-next");

    if (titleEl) titleEl.textContent = basenameOf(info.resolvedPath) || info.resolvedPath;
    if (countEl) {
      countEl.textContent =
        lightboxItems.length > 1 ? `${lightboxIndex + 1} / ${lightboxItems.length}` : "";
      countEl.style.display = lightboxItems.length > 1 ? "" : "none";
    }
    if (sizeEl) sizeEl.textContent = formatBytes(info.size);
    if (pathEl) pathEl.textContent = info.resolvedPath;
    if (prevBtn) prevBtn.style.display = lightboxItems.length > 1 ? "" : "none";
    if (nextBtn) nextBtn.style.display = lightboxItems.length > 1 ? "" : "none";

    lightboxZoomed = false;
    if (stageEl) {
      const loading = doc.createElement("div");
      loading.className = "cqo-lb-status";
      loading.textContent = t.loadingPreview;
      stageEl.replaceChildren(loading);
    }

    void fetchPreview(info, 1600)
      .then((preview) => {
        if (disposed || lightboxReqToken !== token || !stageEl?.isConnected) return;
        if (!preview?.dataUrl) {
          renderLightboxError(stageEl, item, t);
          return;
        }
        const img = doc.createElement("img");
        img.className = "cqo-lb-img";
        img.src = preview.dataUrl;
        img.alt = basenameOf(info.resolvedPath);
        img.addEventListener("click", (ev) => {
          ev.stopPropagation();
          lightboxZoomed = !lightboxZoomed;
          img.classList.toggle("cqo-lb-img-zoomed", lightboxZoomed);
        });
        img.addEventListener(
          "error",
          () => {
            if (!disposed && lightboxReqToken === token && stageEl.isConnected) {
              renderLightboxError(stageEl, item, t);
            }
          },
          { once: true },
        );
        stageEl.replaceChildren(img);

        // Gently preload next image only (avoids spawning burst of concurrent sips on NFS)
        if (lightboxItems.length > 1) {
          const nextIdx = (lightboxIndex + 1) % lightboxItems.length;
          const nextResolved = lightboxItems[nextIdx]?.resolved;
          if (nextResolved?.resolvedPath) {
            void fetchPreview(nextResolved, 1600).catch(() => undefined);
          }
        }
      })
      .catch(() => {
        if (disposed || lightboxReqToken !== token || !stageEl?.isConnected) return;
        renderLightboxError(stageEl, item, t);
      });
  }

  function openLightbox(entries, initialIndex, platformInfo) {
    if (disposed || !entries.length) return;
    hideHoverCard();
    closeContextMenu(false);
    closeLightbox();
    syncTheme();

    lightboxReturnFocus = doc.activeElement;
    const t = labels();
    const hostIsMac = platformInfo.platform === "darwin";
    const canLocalOpen = adapter.isLoopbackClient !== false;
    lightboxItems = entries;
    lightboxIndex = Math.max(0, Math.min(initialIndex, entries.length - 1));

    const backdrop = doc.createElement("div");
    backdrop.className = "cqo-lb-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("tabindex", "-1");
    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) closeLightbox();
    });

    const topbar = doc.createElement("div");
    topbar.className = "cqo-lb-topbar";
    topbar.addEventListener("click", (ev) => ev.stopPropagation());

    const metaGroup = doc.createElement("div");
    metaGroup.className = "cqo-lb-meta";
    const titleEl = doc.createElement("span");
    titleEl.className = "cqo-lb-title";
    const countEl = doc.createElement("span");
    countEl.className = "cqo-lb-count";
    const sizeEl = doc.createElement("span");
    sizeEl.className = "cqo-lb-size";
    metaGroup.append(titleEl, countEl, sizeEl);

    const actionsGroup = doc.createElement("div");
    actionsGroup.className = "cqo-lb-actions";

    const makeToolbarBtn = (iconName, label, onClick) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "cqo-lb-btn";
      btn.title = label;
      btn.setAttribute("aria-label", label);
      btn.append(createIcon(doc, iconName, 15));
      const span = doc.createElement("span");
      span.className = "cqo-lb-btn-text";
      span.textContent = label;
      btn.append(span);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        try {
          onClick();
        } catch {
          // Swallow safely
        }
      });
      return btn;
    };

    if (canLocalOpen) {
      if (platformInfo.quickLookSupported) {
        actionsGroup.append(
          makeToolbarBtn("eye", t.quickLookShort, () => {
            const cur = lightboxItems[lightboxIndex];
            if (cur) actions.open(cur, "quicklook");
          }),
        );
      }
      actionsGroup.append(
        makeToolbarBtn("external", t.openDefault, () => {
          const cur = lightboxItems[lightboxIndex];
          if (cur) actions.open(cur, "system");
        }),
        makeToolbarBtn("dir", hostIsMac ? t.revealShort : t.revealExplorerShort, () => {
          const cur = lightboxItems[lightboxIndex];
          if (cur) actions.open(cur, "reveal");
        }),
      );
    }
    actionsGroup.append(
      makeToolbarBtn("copy", t.copyPath, () => {
        const cur = lightboxItems[lightboxIndex];
        if (cur?.resolved?.resolvedPath) {
          void copyToClipboard(cur.resolved.resolvedPath, t.copiedPath);
        }
      }),
    );

    const zoomBtn = doc.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "cqo-lb-icon-btn";
    zoomBtn.title = t.zoomToggle;
    zoomBtn.setAttribute("aria-label", t.zoomToggle);
    zoomBtn.append(createIcon(doc, "zoomIn", 16));
    zoomBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const img = backdrop.querySelector(".cqo-lb-img");
      if (!img) return;
      lightboxZoomed = !lightboxZoomed;
      img.classList.toggle("cqo-lb-img-zoomed", lightboxZoomed);
    });

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "cqo-lb-icon-btn";
    closeBtn.title = t.close;
    closeBtn.setAttribute("aria-label", t.close);
    closeBtn.append(createIcon(doc, "close", 16));
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeLightbox();
    });

    actionsGroup.append(zoomBtn, closeBtn);
    topbar.append(metaGroup, actionsGroup);

    const body = doc.createElement("div");
    body.className = "cqo-lb-body";
    body.addEventListener("click", (ev) => {
      if (ev.target === body) closeLightbox();
    });

    const prevBtn = doc.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "cqo-lb-nav cqo-lb-prev";
    prevBtn.title = t.prevImage;
    prevBtn.setAttribute("aria-label", t.prevImage);
    prevBtn.append(createIcon(doc, "chevronLeft", 20));
    prevBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (lightboxItems.length < 2) return;
      lightboxIndex = (lightboxIndex - 1 + lightboxItems.length) % lightboxItems.length;
      renderLightboxCurrent(platformInfo);
    });

    const stage = doc.createElement("div");
    stage.className = "cqo-lb-stage";
    stage.addEventListener("click", (ev) => {
      if (ev.target === stage) closeLightbox();
    });

    const nextBtn = doc.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "cqo-lb-nav cqo-lb-next";
    nextBtn.title = t.nextImage;
    nextBtn.setAttribute("aria-label", t.nextImage);
    nextBtn.append(createIcon(doc, "chevronRight", 20));
    nextBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (lightboxItems.length < 2) return;
      lightboxIndex = (lightboxIndex + 1) % lightboxItems.length;
      renderLightboxCurrent(platformInfo);
    });

    body.append(prevBtn, stage, nextBtn);

    const footer = doc.createElement("div");
    footer.className = "cqo-lb-footer";
    footer.addEventListener("click", (ev) => ev.stopPropagation());
    const pathEl = doc.createElement("span");
    pathEl.className = "cqo-lb-path";
    footer.append(pathEl);

    backdrop.append(topbar, body, footer);
    root.append(backdrop);
    lightboxEl = backdrop;
    renderLightboxCurrent(platformInfo);
    closeBtn.focus?.();
  }

  function handleMenuKeyDown(event) {
    if (!menuEl) return false;
    const items = [...menuEl.querySelectorAll('button[role="menuitem"]')];
    if (!items.length) return false;
    const idx = items.indexOf(doc.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      items[(idx + 1 + items.length) % items.length]?.focus?.();
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      items[(idx <= 0 ? items.length - 1 : idx - 1)]?.focus?.();
      return true;
    }
    if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      items[0]?.focus?.();
      return true;
    }
    if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      items[items.length - 1]?.focus?.();
      return true;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu(true);
      return true;
    }
    return false;
  }

  function handleLightboxFocusTrap(event) {
    if (!lightboxEl || event.key !== "Tab") return false;
    const focusables = [...lightboxEl.querySelectorAll("button")].filter(
      (btn) => btn.style.display !== "none" && !btn.disabled,
    );
    if (!focusables.length) return false;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && (doc.activeElement === first || !lightboxEl.contains(doc.activeElement))) {
      event.preventDefault();
      event.stopPropagation();
      last.focus();
      return true;
    }
    if (!event.shiftKey && (doc.activeElement === last || !lightboxEl.contains(doc.activeElement))) {
      event.preventDefault();
      event.stopPropagation();
      first.focus();
      return true;
    }
    return false;
  }

  function handleGlobalKeyDown(event) {
    try {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        if (menuEl) {
          event.preventDefault();
          event.stopPropagation();
          closeContextMenu(true);
          return;
        }
        if (lightboxEl) {
          event.preventDefault();
          event.stopPropagation();
          closeLightbox();
          return;
        }
        hideHoverCard();
        return;
      }
      if (menuEl && handleMenuKeyDown(event)) return;
      if (!lightboxEl) return;
      if (handleLightboxFocusTrap(event)) return;
      if (event.key === "ArrowLeft" && lightboxItems.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        lightboxIndex = (lightboxIndex - 1 + lightboxItems.length) % lightboxItems.length;
        renderLightboxCurrent(actions.getPlatformInfo());
      } else if (event.key === "ArrowRight" && lightboxItems.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        lightboxIndex = (lightboxIndex + 1) % lightboxItems.length;
        renderLightboxCurrent(actions.getPlatformInfo());
      }
    } catch {
      // Never propagate uncaught errors to host app
    }
  }

  function handleGlobalPointerDown(event) {
    try {
      if (menuEl && !menuEl.contains(event.target)) {
        closeContextMenu(false);
      }
    } catch {
      // Ignore safely
    }
  }

  function handleGlobalScroll() {
    try {
      // Only hide hover card on scroll; keep context menu open so chat auto-scroll never flickers it away
      hideHoverCard();
    } catch {
      // Ignore safely
    }
  }

  function handleGlobalPointerCancel() {
    try {
      hideHoverCard();
    } catch {
      // Ignore safely
    }
  }

  function handleGlobalFocusIn(event) {
    try {
      if (!hoverTargetEl) return;
      const target = event.target;
      if (target && (root.contains(target) || hoverTargetEl.contains(target))) return;
      hideHoverCard();
    } catch {
      // Ignore safely
    }
  }

  function handleWindowBlurOrResize() {
    try {
      hideHoverCard();
      closeContextMenu(false);
    } catch {
      // Ignore safely
    }
  }

  const win = doc.defaultView;
  doc.addEventListener("keydown", handleGlobalKeyDown, true);
  doc.addEventListener("pointerdown", handleGlobalPointerDown, true);
  doc.addEventListener("pointercancel", handleGlobalPointerCancel, true);
  doc.addEventListener("focusin", handleGlobalFocusIn, true);
  doc.addEventListener("scroll", handleGlobalScroll, true);
  win?.addEventListener("blur", handleWindowBlurOrResize);
  win?.addEventListener("resize", handleWindowBlurOrResize);
  win?.visualViewport?.addEventListener?.("resize", handleWindowBlurOrResize);

  return {
    scheduleHoverCard,
    hideHoverCard,
    clearHoverIfTarget,
    openContextMenu,
    closeContextMenu,
    openLightbox,
    closeLightbox,
    showToast,
    copyToClipboard,
    isOverlayEvent(target) {
      return Boolean(target && root.contains(target));
    },
    dispose() {
      disposed = true;
      hideHoverCard();
      closeContextMenu(false);
      closeLightbox();
      clearTimeout(toastTimer);
      thumbCache.clear();
      thumbCacheBytes = 0;
      inFlightPreviews.clear();
      doc.removeEventListener("keydown", handleGlobalKeyDown, true);
      doc.removeEventListener("pointerdown", handleGlobalPointerDown, true);
      doc.removeEventListener("pointercancel", handleGlobalPointerCancel, true);
      doc.removeEventListener("focusin", handleGlobalFocusIn, true);
      doc.removeEventListener("scroll", handleGlobalScroll, true);
      win?.removeEventListener("blur", handleWindowBlurOrResize);
      win?.removeEventListener("resize", handleWindowBlurOrResize);
      win?.visualViewport?.removeEventListener?.("resize", handleWindowBlurOrResize);
      try {
        mount.dispose();
      } catch {
        root.remove();
      }
    },
  };
}
