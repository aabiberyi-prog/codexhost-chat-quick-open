# Changelog

## 1.0.4

- Added 3 marketplace showcase screenshots (`1920×1200`, `16:10`) demonstrating inline path links with hover image thumbnails, the built-in in-window lightbox gallery, and the dark-mode context menu with executable guard badges.
- Updated `scripts/build.mjs` to bundle all `manifest.screenshots` assets cleanly into the release ZIP archive.

## 1.0.3

- **Hover tooltip cleanup**: Prevented `hovering` tooltip suppression flag from sticking when a hovered target detaches within 220ms, pointer moves directly onto unmarked text, or `pointercancel` / `focusin` fires.
- **Live Codex Desktop thread detection**: Supported zero-rect `[data-above-composer-conversation-id]` portals inside visible composer containers, live active sidebar row reads, stricter local thread-tree checks, and click/contextmenu/hover thread re-verification.
- **Streaming & candidate parsing**: Restored marking after `[data-streaming="true"]` ends with unchanged text, fixed outer invalid candidates swallowing valid inner paths, matched `[data-file-reference][data-inline-mention-interactive=""]`, parsed `path:10:2-12:4` ranges and percent-encoded `%3A12` filenames, added `Enter` keyboard activation, and opened URLs in the client browser on non-loopback CH Web clients.
- **Backend security & resilience**: Expanded macOS LaunchServices executable guards (`.term`, `.dylib`, `.tcl`, `.class`, `.service`, `.scptd`), separated Mach-O/ELF/PE binaries from editable text scripts, enforced `realpath` containment for relative probes, prevented hung-mount thread-pool exhaustion, fixed `fsOpen` timeout descriptor leaks, and capped `readSettings()` at 1s within the 6s RPC deadline.
