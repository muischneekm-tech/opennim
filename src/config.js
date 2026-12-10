import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_IMAGE_MODEL = "black-forest-labs/flux.1-dev";
export const DEFAULT_VIDEO_MODEL = "nvidia/cosmos-predict2.5";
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
    imageDefaults: {
      mode: "text-to-image",
      width: 1024,
      height: 1024,
      cfg_scale: 7,
      steps: 30,
    },
    videoDefaults: {
      mode: null,
      num_frames: 121,
      fps: 16,
      resolution: "720p",
    },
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

export async function loadConfig() {
  const file = configPath();
  const defaults = defaultConfig();
  try {
    const raw = await fs.promises.readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    return mergeDeep(defaults, parsed);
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
