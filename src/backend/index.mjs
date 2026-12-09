import { normalizeSettings } from "../shared/constants.mjs";
import { createOpenerService } from "./opener.mjs";
import { createPathResolver } from "./path-resolver.mjs";
import { createThreadCwdResolver } from "./thread-cwd.mjs";

const SETTINGS_CACHE_TTL_MS = 1_500;
const SETTINGS_READ_TIMEOUT_MS = 1_000;
const RPC_HARD_DEADLINE_MS = 6_000;

function withHardDeadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms deadline`)), ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function assertObjectParams(params, methodName) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`Invalid params for ${methodName}`);
  }
}

export async function activate(ctx) {
  const resolveThreadCwd = createThreadCwdResolver({
    extensionDataDir: ctx.dataDir,
  });
  const pathResolver = createPathResolver({
    resolveThreadCwd,
  });
  const opener = createOpenerService({
    dataDir: ctx.dataDir,
  });

  let cachedSettings = null;
  let cachedSettingsAt = 0;
  let settingsInFlight = null;

  /**
   * Authoritatively read settings from Host storage with a 1s read cap so a slow host call
   * can never push the overall RPC past CodexHost's 10s SIGKILL limit.
   */
  async function getSettings() {
    const now = Date.now();
    if (cachedSettings && now - cachedSettingsAt < SETTINGS_CACHE_TTL_MS) {
      return cachedSettings;
    }
    if (settingsInFlight) return settingsInFlight;
    settingsInFlight = (async () => {
      try {
        const raw = await withHardDeadline(
          ctx.readSettings(),
          SETTINGS_READ_TIMEOUT_MS,
          "readSettings",
        );
        const normalized = normalizeSettings(raw);
        cachedSettings = normalized;
        cachedSettingsAt = Date.now();
        return normalized;
      } catch {
        return cachedSettings ?? normalizeSettings({});
      } finally {
        settingsInFlight = null;
      }
    })();
    return settingsInFlight;
  }

  ctx.handle("resolveBatch", async (params) => {
    assertObjectParams(params, "resolveBatch");
    return withHardDeadline(
      (async () => {
        const settings = await getSettings();
        return pathResolver.resolveBatch(params, settings);
      })(),
      RPC_HARD_DEADLINE_MS,
      "resolveBatch",
    );
  });

  ctx.handle("openTarget", async (params) => {
    assertObjectParams(params, "openTarget");
    return withHardDeadline(
      (async () => {
        const settings = await getSettings();
        return opener.openTarget(params, settings);
      })(),
      RPC_HARD_DEADLINE_MS,
      "openTarget",
    );
  });

  ctx.handle("readImagePreview", async (params) => {
    assertObjectParams(params, "readImagePreview");
    return withHardDeadline(
      opener.readImagePreview(params),
      RPC_HARD_DEADLINE_MS,
      "readImagePreview",
    );
  });

  ctx.handle("health", async () => {
    return withHardDeadline(opener.health(), RPC_HARD_DEADLINE_MS, "health");
  });

  return async () => {
    pathResolver.clearCache();
    await opener.dispose();
  };
}
