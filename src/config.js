import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_VIDEO_MODEL,
  RETIRED_MODELS,
  checkConstraint,
  modelInfo,
} from "./nim.js";

export { DEFAULT_IMAGE_MODEL, DEFAULT_VIDEO_MODEL };
export const DEFAULT_BASE_URL = "https://ai.api.nvidia.com";

export function defaultConfig() {
  return {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: null,
    imageModel: DEFAULT_IMAGE_MODEL,
    videoModel: DEFAULT_VIDEO_MODEL,
    imageEndpoint: null,
    videoEndpoint: null,
    outputDir: null,
    // Model specific values (e.g. FLUX.2 requires cfg_scale=1) live in the
    // model registry; only user overrides are stored here.
    imageDefaults: {},
    videoDefaults: {},
  };
}

export function configDir() {
  const override = process.env.NIM_MEDIA_CONFIG_DIR;
  if (override) return path.resolve(override);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "opennim");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "opennim");
}

export function configPath() {
  return path.join(configDir(), "config.json");
}

function mergeDeep(base, extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return extra ?? base;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (value && typeof value === "object" && !Array.isArray(value) && base?.[key] && typeof base[key] === "object") {
      out[key] = mergeDeep(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Drops stored default values that the current model does not accept.
 * Old versions wrote cfg_scale=7 / steps=30 / mode=... which makes every
 * request fail with HTTP 422 or silently degrades quality. Dropping the value
 * lets the model registry supply the correct default.
 */
function sanitizeDefaults(defaults, info) {
  if (!defaults || typeof defaults !== "object") return {};
  if (!info) return defaults;
  const out = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (value === undefined || value === null) continue;
    if (info.allowed && !info.allowed.has(key)) continue;
    const constraint = info.constraints?.[key];
    if (constraint && !checkConstraint(constraint, value).ok) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Migrates config files written by older versions: retired model ids are
 * replaced with the current defaults and stale parameter defaults are dropped.
 */
export function migrateConfig(config) {
  const retiredImage = RETIRED_MODELS.has(config.imageModel) || !config.imageModel;
  const retiredVideo = RETIRED_MODELS.has(config.videoModel) || !config.videoModel;
  if (retiredImage) config.imageModel = DEFAULT_IMAGE_MODEL;
  if (retiredVideo) config.videoModel = DEFAULT_VIDEO_MODEL;
  // Defaults that were tuned for a retired model are dropped as well, so the
  // new model starts with its own registry defaults.
  config.imageDefaults = sanitizeDefaults(
    retiredImage ? {} : config.imageDefaults,
    modelInfo(config.imageModel),
  );
  config.videoDefaults = sanitizeDefaults(
    retiredVideo ? {} : config.videoDefaults,
    modelInfo(config.videoModel),
  );
  return config;
}

export async function loadConfig() {
  const file = configPath();
  const defaults = defaultConfig();
  try {
    const raw = await fs.promises.readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    return migrateConfig(mergeDeep(defaults, parsed));
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      throw new Error(`Could not read config at ${file}: ${error.message}`);
    }
    return defaults;
  }
}

export async function saveConfig(config) {
  const file = configPath();
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  if (process.platform !== "win32") {
    await fs.promises.chmod(file, 0o600).catch(() => {});
  }
  return file;
}

export function maskKey(key) {
  if (!key) return null;
  const value = String(key);
  if (value.length <= 8) return "*".repeat(value.length);
  return `${value.slice(0, 4)}${"*".repeat(Math.max(4, value.length - 8))}${value.slice(-4)}`;
}

export function resolveApiKey(config) {
  return (
    config?.apiKey ||
    process.env.NVIDIA_API_KEY ||
    process.env.NIM_API_KEY ||
    process.env.NGC_API_KEY ||
    null
  );
}

export function defaultOutputDir(config) {
  if (config?.outputDir) return path.resolve(config.outputDir);
  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  return path.join(projectDir, "nim-media");
}
