import fs from "node:fs";
import path from "node:path";

export class NimError extends Error {
  constructor(message, { status, details, hint } = {}) {
    super(message);
    this.name = "NimError";
    this.status = status;
    this.details = details;
    this.hint = hint;
  }
}

/**
 * Model registry.
 *
 * Every entry was verified against https://ai.api.nvidia.com (December 2026):
 * the endpoint path, the accepted request fields and the response shape are
 * taken from the official OpenAPI specs on build.nvidia.com.
 *
 * `bodyStyle` decides which payload builder is used:
 *   "genai"  -> POST /v1/genai/<model>   (FLUX.2 / FLUX.3 image endpoints)
 *   "cosmos" -> POST /v1/cosmos/<model>  (Cosmos3 Nano: image + video)
 *
 * Self-hosted NIM deployments (any base URL that is not api.nvidia.com) are
 * routed to the universal POST /v1/infer route instead.
 */
export const MODELS = {
  "black-forest-labs/flux.2-klein-4b": {
    kind: "image",
    endpoint: "/v1/genai/black-forest-labs/flux.2-klein-4b",
    bodyStyle: "genai",
    // The preview API rejects unknown fields (additionalProperties: false).
    allowed: new Set([
      "prompt",
      "width",
      "height",
      "steps",
      "cfg_scale",
      "samples",
      "image",
    ]),
    defaults: { width: 1024, height: 1024, steps: 4, cfg_scale: 1 },
    constraints: {
      width: { values: [768, 832, 896, 960, 1024, 1088, 1152, 1216, 1280, 1344], numeric: true },
      height: { values: [768, 832, 896, 960, 1024, 1088, 1152, 1216, 1280, 1344], numeric: true },
      steps: { min: 1, max: 4 },
      // The preview endpoint rejects anything above 1 with HTTP 422.
      cfg_scale: { min: 1, max: 1 },
      samples: { min: 1, max: 1 },
    },
    note: "FLUX.2 [klein] 4B - fastest FLUX.2 image model (text-to-image and editing).",
  },
  "black-forest-labs/flux-3-image-klein": {
    kind: "image",
    endpoint: "/v1/genai/black-forest-labs/flux-3-image-klein",
    bodyStyle: "genai",
    allowed: new Set([
      "prompt",
      "width",
      "height",
      "steps",
      "cfg_scale",
      "samples",
      "image",
    ]),
    defaults: { width: 1024, height: 1024, steps: 50, cfg_scale: 4 },
    constraints: {
      width: { min: 512, max: 1568, multipleOf: 16 },
      height: { min: 512, max: 1568, multipleOf: 16 },
      steps: { min: 1, max: 50 },
      cfg_scale: { min: 1, max: 20 },
      samples: { min: 1, max: 1 },
    },
    note: "FLUX.3 [klein] Image - newest FLUX image model on build.nvidia.com.",
  },
  "nvidia/cosmos3-nano": {
    kind: "both",
    endpoint: "/v1/cosmos/nvidia/cosmos3-nano",
    bodyStyle: "cosmos",
    allowed: new Set([
      "model_mode",
      "prompt",
      "negative_prompt",
      "resolution",
      "num_frames",
      "num_inference_steps",
      "fps",
      "guidance_scale",
      "flow_shift",
      "input_reference",
    ]),
    defaults: { resolution: "720", num_frames: 189, fps: 24, num_inference_steps: 35 },
    constraints: {
      resolution: {
        values: [
          "256",
          "256_16_9",
          "256_1_1",
          "256_9_16",
          "256_4_3",
          "256_3_4",
          "480",
          "480_16_9",
          "480_1_1",
          "480_9_16",
          "480_4_3",
          "480_3_4",
          "720",
          "720_16_9",
          "720_1_1",
          "720_9_16",
          "720_4_3",
          "720_3_4",
        ],
      },
      num_frames: { min: 25, max: 397 },
      fps: { min: 1, max: 60 },
      num_inference_steps: { min: 1, max: 100 },
      guidance_scale: { min: 1, max: 7 },
    },
    note: "NVIDIA Cosmos3 Nano - text/image to video (VP9 MP4) and text to image (JPEG).",
  },
};

export const DEFAULT_IMAGE_MODEL = "black-forest-labs/flux.2-klein-4b";
export const DEFAULT_VIDEO_MODEL = "nvidia/cosmos3-nano";

/** Model ids that exist in old config files but were removed from the API. */
export const RETIRED_MODELS = new Set([
  "black-forest-labs/flux.1-dev",
  "black-forest-labs/flux.1-schnell",
  "stabilityai/stable-diffusion-3-medium",
  "nvidia/cosmos-predict2.5",
  "nvidia/cosmos-predict1-7b-text2world",
]);

export function modelInfo(model) {
  return MODELS[model] || null;
}

export function listModels() {
  return Object.entries(MODELS).map(([id, info]) => ({
    id,
    kind: info.kind,
    endpoint: info.endpoint,
    note: info.note,
  }));
}

/* --------------------------------------------------------------- routing --- */

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * True for NVIDIA's hosted API hosts. Everything else (localhost, a LAN
 * address, a reverse proxy) is treated as a self-hosted NIM deployment.
 */
export function isCloudBaseUrl(baseUrl) {
  const url = parseUrl(baseUrl);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return host === "api.nvidia.com" || host.endsWith(".api.nvidia.com");
}

/** True for loopback/LAN addresses where a local NIM container usually runs. */
export function isLocalBaseUrl(baseUrl) {
  const url = parseUrl(baseUrl);
  if (!url) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host === "host.docker.internal" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

/**
 * True when a URL/path points at the universal NIM inference route.
 * Self-hosted NIM containers serve POST /v1/infer instead of the cloud
 * model paths such as /v1/cosmos/<model> or /v1/genai/<model>.
 */
export function isInferEndpoint(value) {
  if (!value) return false;
  let pathname;
  try {
    pathname = new URL(String(value), "http://localhost").pathname;
  } catch {
    return false;
  }
  return /^\/(v1\/)?infer\/?$/i.test(pathname);
}

/**
 * Resolves the URL for one generation request.
 *
 * - explicit endpoint (full URL or path) always wins;
 * - NVIDIA cloud hosts use the model registry path
 *   (/v1/genai/<model> or /v1/cosmos/<model>);
 * - any other host is treated as a self-hosted NIM and uses /v1/infer.
 *
 * Returns { url, infer, selfHosted } so the caller can add the "model"
 * field for /v1/infer and produce accurate error hints.
 */
export function resolveEndpoint(model, { endpoint = null, baseUrl = "https://ai.api.nvidia.com" } = {}) {
  const base = String(baseUrl || "https://ai.api.nvidia.com").replace(/\/+$/, "");
  const selfHosted = !isCloudBaseUrl(base);

  if (endpoint) {
    const value = String(endpoint).trim();
    if (/^https?:\/\//i.test(value)) {
      return { url: value, infer: isInferEndpoint(value), selfHosted: !isCloudBaseUrl(value) };
    }
    return {
      url: `${base}/${value.replace(/^\/+/, "")}`,
      infer: isInferEndpoint(value),
      selfHosted,
    };
  }

  if (isInferEndpoint(base)) {
    return { url: base, infer: true, selfHosted };
  }

  if (selfHosted) {
    return { url: `${base}/v1/infer`, infer: true, selfHosted: true };
  }

  const info = modelInfo(model);
  return {
    url: info?.endpoint
      ? `${base}${info.endpoint}`
      : `${base}/v1/genai/${String(model).replace(/^\/+/, "")}`,
    infer: false,
    selfHosted: false,
  };
}

const BASE64_KEYS = new Set([
  "base64",
  "b64_json",
  "b64_image",
  "b64_video",
  "image_base64",
  "video_base64",
  "image",
  "video",
  "data",
  "content",
  "output",
  "result",
  "artifact",
]);

const URL_KEYS = new Set([
  "url",
  "image_url",
  "video_url",
  "signed_url",
  "asset_url",
  "download_url",
  "output_url",
]);

const IMAGE_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

const VIDEO_EXT = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-msvideo": "avi",
};

export function detectMediaType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const b = buffer;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.slice(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (b.slice(0, 4).toString("ascii") === "RIFF" && b.slice(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (b.slice(4, 8).toString("ascii") === "ftyp") return "video/mp4";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm";
  if (b.slice(0, 4).toString("ascii") === "RIFF" && b.slice(8, 12).toString("ascii") === "AVI ") return "video/x-msvideo";
  return null;
}

export function extensionFor(mediaType, fallback = "bin") {
  return IMAGE_EXT[mediaType] || VIDEO_EXT[mediaType] || fallback;
}

function isProbablyBase64(value) {
  if (typeof value !== "string" || value.length < 16) return false;
  if (!/^[A-Za-z0-9+/=_\-\s]+$/.test(value)) return false;
  const compact = value.replace(/\s+/g, "");
  return compact.length % 4 === 0 || compact.length % 4 === 3;
}

export function collectMediaCandidates(payload) {
  const found = [];
  const visit = (node, keyHint) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, keyHint);
      return;
    }
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) visit(value, key);
      return;
    }
    if (typeof node !== "string") return;

    if (node.startsWith("data:")) {
      const match = /^data:([^;,]+)?;base64,(.+)$/s.exec(node);
      if (match) {
        found.push({ kind: "base64", value: match[2], mimeType: match[1] || null, hint: keyHint });
        return;
      }
    }

    if (URL_KEYS.has(keyHint) && /^https?:\/\//i.test(node)) {
      found.push({ kind: "url", value: node, hint: keyHint });
      return;
    }

    if (BASE64_KEYS.has(keyHint) && isProbablyBase64(node)) {
      found.push({ kind: "base64", value: node, mimeType: null, hint: keyHint });
    }
  };
  visit(payload, null);
  return found;
}

/**
 * Returns the first finishReason that is not SUCCESS (e.g. CONTENT_FILTERED).
 * FLUX returns HTTP 200 with a placeholder JPEG in that case, so the caller
 * has to inspect the body to know that the result was filtered.
 */
export function finishReasonFor(payload) {
  const artifacts = payload?.artifacts;
  if (!Array.isArray(artifacts)) return null;
  for (const artifact of artifacts) {
    const finish = artifact?.finishReason;
    if (finish && String(finish).toUpperCase() !== "SUCCESS") return String(finish);
  }
  return null;
}

export function contentFilterWarning(reason) {
  if (reason === "CONTENT_FILTERED") {
    return (
      "NVIDIA's safety filter flagged this request (CONTENT_FILTERED). " +
      "The returned file is NVIDIA's placeholder, not a generated result. " +
      "Rephrase the prompt and try again."
    );
  }
  return `NVIDIA reported finishReason=${reason}; the returned file may be a placeholder.`;
}

/* ----------------------------------------------------------- constraints --- */

/**
 * Validates one field against the model constraints. Returns
 * { ok: true, value } or { ok: false, reason }.
 */
export function checkConstraint(constraint, value) {
  if (!constraint) return { ok: true, value };
  if (Array.isArray(constraint.values) && !constraint.values.includes(value)) {
    return {
      ok: false,
      reason: `must be one of: ${constraint.values.join(", ")}`,
    };
  }
  if (constraint.min !== undefined && value < constraint.min) {
    return { ok: false, reason: `must be >= ${constraint.min}` };
  }
  if (constraint.max !== undefined && value > constraint.max) {
    return { ok: false, reason: `must be <= ${constraint.max}` };
  }
  if (constraint.multipleOf && value % constraint.multipleOf !== 0) {
    return { ok: false, reason: `must be a multiple of ${constraint.multipleOf}` };
  }
  return { ok: true, value };
}

/**
 * Drops fields the model does not accept and reports the dropped ones.
 * The NVIDIA preview API rejects unknown fields with HTTP 422, so this is
 * what keeps a request from failing because of an unsupported option.
 *
 * Values that violate the model constraints are clamped to the closest
 * allowed value - a request that is slightly off should still produce an
 * image instead of an error.
 */
export function applyModelSchema(body, info) {
  const dropped = [];
  const clamped = [];
  const out = {};

  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) continue;

    if (info?.allowed && !info.allowed.has(key)) {
      dropped.push(key);
      continue;
    }

    const constraint = info?.constraints?.[key];
    const check = checkConstraint(constraint, value);
    if (!check.ok) {
      const fixed = closestAllowedValue(constraint, value);
      if (fixed === undefined) {
        throw new NimError(
          `Invalid value for "${key}": ${check.reason}.`,
          {
            details: `Model ${info?.id || ""} accepts: ${JSON.stringify(info?.constraints?.[key] || {})}`,
          },
        );
      }
      clamped.push(`${key}: ${value} -> ${fixed}`);
      out[key] = fixed;
      continue;
    }
    out[key] = value;
  }

  return { body: out, dropped, clamped };
}

/**
 * Finds the allowed value that is closest to the requested one.
 * Returns undefined when the value cannot be repaired automatically - for
 * enum-like fields (resolution, mode) guessing would be wrong.
 */
export function closestAllowedValue(constraint, value) {
  if (!constraint) return undefined;
  if (Array.isArray(constraint.values) && constraint.values.length) {
    const numeric = constraint.values
      .filter((entry) => typeof entry === "number")
      .map((entry) => ({ entry, distance: Math.abs(entry - value) }))
      .sort((a, b) => a.distance - b.distance);
    if (numeric.length && (constraint.numeric || typeof value === "number")) return numeric[0].entry;
    // A string enum cannot be guessed - the caller reports the problem.
    return undefined;
  }
  if (constraint.min !== undefined && constraint.max !== undefined) {
    return Math.min(Math.max(value, constraint.min), constraint.max);
  }
  if (constraint.min !== undefined) return constraint.min;
  if (constraint.max !== undefined) return constraint.max;
  return undefined;
}

/* ------------------------------------------------------------- payloads --- */

/**
 * Body for the /v1/genai/ endpoints (FLUX.2 / FLUX.3).
 * Only the fields the model accepts are sent; "mode" is not part of the
 * current schemas and "n" is called "samples".
 */
export function buildImageBody(params, defaults = {}, info = null) {
  const body = {
    prompt: params.prompt,
  };

  const pick = (key, fallback) => {
    const value = params[key] ?? defaults[key] ?? fallback;
    return value;
  };

  body.width = pick("width", info?.defaults?.width ?? 1024);
  body.height = pick("height", info?.defaults?.height ?? 1024);
  body.steps = pick("steps", info?.defaults?.steps ?? 30);
  // Config defaults win over the model defaults, but the model default is a
  // better fallback than a hardcoded 4 (FLUX.2 only accepts cfg_scale=1).
  body.cfg_scale = params.cfg_scale ?? defaults.cfg_scale ?? info?.defaults?.cfg_scale ?? 4;

  if (params.count !== undefined && params.count !== null) {
    body.samples = params.count;
  } else if (defaults.samples !== undefined) {
    body.samples = defaults.samples;
  }

  if (params.image_path) {
    body.image = readImageAsDataUri(params.image_path);
  }

  if (params.extra_body && typeof params.extra_body === "object") {
    Object.assign(body, params.extra_body);
  }

  return body;
}

/**
 * Body for `text2image` on the cosmos endpoint.
 * The cosmos API is a discriminated union; image generation uses the
 * "text2image" mode and must not send video fields such as num_frames.
 */
export function buildCosmosImageBody(params, defaults = {}, info = null) {
  const body = {
    model_mode: "text2image",
    prompt: params.prompt,
    resolution: params.resolution ?? defaults.resolution ?? "720_1_1",
    num_inference_steps: params.steps ?? 50,
  };

  if (params.negative_prompt) body.negative_prompt = params.negative_prompt;
  if (params.guidance_scale !== undefined && params.guidance_scale !== null) {
    body.guidance_scale = params.guidance_scale;
  }
  if (params.extra_body && typeof params.extra_body === "object") {
    Object.assign(body, params.extra_body);
  }

  return body;
}

/**
 * Body for the /v1/cosmos/ endpoint (Cosmos3 Nano).
 * The API is a discriminated union on "model_mode".
 */
export function buildVideoBody(params, defaults = {}, info = null) {
  const imageReference = params.image_path
    ? readImageAsDataUri(params.image_path)
    : params.input_reference || null;

  const mode = imageReference ? "image2video" : "text2video";

  const body = {
    model_mode: mode,
    prompt: params.prompt,
  };

  if (mode === "image2video") {
    body.input_reference = imageReference;
  }

  const pick = (key, fallback) => params[key] ?? defaults[key] ?? fallback;

  body.resolution = pick("resolution", info?.defaults?.resolution ?? "720");
  body.num_frames = pick("num_frames", info?.defaults?.num_frames ?? 189);
  body.fps = pick("fps", info?.defaults?.fps ?? 24);
  body.num_inference_steps = pick("num_inference_steps", info?.defaults?.num_inference_steps ?? 35);

  if (params.negative_prompt) body.negative_prompt = params.negative_prompt;
  if (params.guidance_scale !== undefined && params.guidance_scale !== null) {
    body.guidance_scale = params.guidance_scale;
  }
  if (params.flow_shift !== undefined && params.flow_shift !== null) {
    body.flow_shift = params.flow_shift;
  }

  if (params.extra_body && typeof params.extra_body === "object") {
    Object.assign(body, params.extra_body);
  }

  return body;
}

/**
 * Reads a local image file and returns it as a base64 data URI.
 */
export function readImageAsDataUri(imagePath) {
  const resolved = path.resolve(imagePath);
  let data;
  try {
    data = fs.readFileSync(resolved);
  } catch (error) {
    throw new NimError(`Could not read the image file "${resolved}": ${error.message}`);
  }
  if (!data.length) {
    throw new NimError(`The image file "${resolved}" is empty.`);
  }
  const mime = detectMediaType(data);
  if (!mime || !mime.startsWith("image/")) {
    throw new NimError(
      `"${resolved}" is not a supported image file (PNG, JPEG, GIF or WebP are supported).`,
    );
  }
  return `data:${mime};base64,${data.toString("base64")}`;
}

/* --------------------------------------------------------------- client --- */

function hostOf(url) {
  const parsed = parseUrl(url);
  return parsed ? parsed.host : url;
}

function httpHint(status, body, { url = "", model = "" } = {}) {
  const selfHosted = url ? !isCloudBaseUrl(url) : false;
  const target = model ? `"${model}"` : "this model";

  if (status === 401) {
    return "The API key was rejected. Store a valid key with the configure_nvidia_nim tool.";
  }
  if (status === 403) {
    return `Access to ${target} is not enabled for your account or the API key is not valid for it. Open the model page on build.nvidia.com and click 'Get API key'.`;
  }
  if (status === 404) {
    if (selfHosted) {
      return (
        `The self-hosted NIM at ${url} returned 404. Self-hosted NIM containers serve ` +
        "POST /v1/infer - set base_url to the container root (e.g. http://localhost:8000) " +
        "or set image_endpoint/video_endpoint to /v1/infer. Also check that the uploaded " +
        "model name matches the model the container serves."
      );
    }
    if (/not found for account/i.test(body)) {
      return `This model is not enabled for your NVIDIA account. Open the model page on build.nvidia.com and click 'Get API key'.`;
    }
    if (/page not found/i.test(body) && /\/v1\/cosmos\//i.test(url)) {
      return (
        "The hosted Cosmos3-Nano preview API is not provisioned for this NVIDIA account, " +
        "so the route does not exist yet (this is why the request returns 'page not found' " +
        "even with a valid key). Open https://build.nvidia.com/nvidia/cosmos3-nano, " +
        "click 'Deploy' / 'Get API key' and accept the preview terms. Alternatively run the " +
        "Cosmos3 NIM container locally and set base_url or video_endpoint to " +
        "http://localhost:8000/v1/infer."
      );
    }
    if (/page not found/i.test(body)) {
      return (
        `The endpoint ${url} does not exist on ${hostOf(url)}. Check the model id and ` +
        "endpoint - some models were retired (HTTP 410), and preview models must be enabled " +
        "on build.nvidia.com first. For a self-hosted NIM use /v1/infer."
      );
    }
    return `The endpoint ${url} returned 404 for ${target}. Check the model id - some models were retired (HTTP 410) - or enable the model on build.nvidia.com.`;
  }
  if (status === 410) {
    return "This model reached end of life and was removed. Use 'black-forest-labs/flux.2-klein-4b' or 'black-forest-labs/flux-3-image-klein' instead.";
  }
  if (status === 422) {
    return "The request body was rejected. Remove the unsupported options (extra_body) or use a model that supports them.";
  }
  if (status === 429) {
    return "Rate limit reached. Wait a moment and try again.";
  }
  return null;
}

export class NimClient {
  constructor({
    baseUrl = "https://ai.api.nvidia.com",
    apiKey,
    fetchImpl = globalThis.fetch,
    timeoutMs = 10 * 60 * 1000,
    pollIntervalMs = 5000,
    onProgress = null,
  } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.selfHosted = !isCloudBaseUrl(this.baseUrl);
    // A self-hosted NIM can run without authentication. The cloud API needs a key.
    if (!apiKey && !this.selfHosted) throw new Error("NVIDIA API key is missing");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.onProgress = onProgress;
  }

  headers(extra = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, image/*, video/*",
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return { ...headers, ...extra };
  }

  async #send(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (error instanceof NimError) throw error;
      if (error?.name === "AbortError") {
        throw new NimError(
          `Request to ${url} timed out after ${Math.round(this.timeoutMs / 1000)} seconds.`,
          {
            hint: "Increase the request timeout, or check that the NIM endpoint is reachable.",
          },
        );
      }
      const code =
        error?.cause?.code || error?.code || error?.cause?.errors?.[0]?.code || "";
      const reason = [code, error?.message].filter(Boolean).join(" - ");
      const local = isLocalBaseUrl(url);
      throw new NimError(
        `Could not reach the NIM endpoint ${url}${reason ? `: ${reason}` : ""}`,
        {
          hint: local
            ? "No NIM server answered. Start the self-hosted NIM container and check that its port is published (for example http://localhost:8000), or set base_url back to https://ai.api.nvidia.com."
            : "Check your internet connection and the configured base_url. For a self-hosted NIM, set base_url to the container URL (for example http://localhost:8000).",
        },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async #readResponse(response) {
    const contentType = (response.headers.get("content-type") || "").split(";")[0].trim();
    if (contentType.startsWith("image/") || contentType.startsWith("video/")) {
      const data = Buffer.from(await response.arrayBuffer());
      return { media: [{ data, mediaType: contentType }], json: null };
    }
    const text = await response.text();
    if (!text) return { media: [], json: null };
    try {
      return { media: [], json: JSON.parse(text) };
    } catch {
      const data = Buffer.from(text, "binary");
      const detected = detectMediaType(data);
      if (detected) return { media: [{ data, mediaType: detected }], json: null };
      return { media: [], json: null, raw: text };
    }
  }

  async #download(url) {
    const headers = {};
    if (this.apiKey && url.startsWith(this.baseUrl)) headers.Authorization = `Bearer ${this.apiKey}`;
    const response = await this.#send(url, { method: "GET", headers });
    if (!response.ok) {
      throw new NimError(`Could not download generated media (HTTP ${response.status})`, {
        status: response.status,
        details: (await response.text()).slice(0, 1000),
        hint: httpHint(response.status, "", { url }),
      });
    }
    const contentType = (response.headers.get("content-type") || "").split(";")[0].trim();
    const data = Buffer.from(await response.arrayBuffer());
    return { data, mediaType: contentType || detectMediaType(data) || "application/octet-stream" };
  }

  async #resolveCandidates(candidates) {
    const media = [];
    for (const candidate of candidates) {
      if (candidate.kind === "url") {
        try {
          media.push(await this.#download(candidate.value));
        } catch (error) {
          throw new NimError(`Failed to download generated media: ${error.message}`);
        }
        continue;
      }
      const data = Buffer.from(candidate.value.replace(/\s+/g, ""), "base64");
      if (!data.length) continue;
      const detected = detectMediaType(data);
      if (!detected && !candidate.mimeType) {
        // Not media data (e.g. a text field that happened to be base64) - ignore it.
        continue;
      }
      const hint = String(candidate.hint || "").toLowerCase();
      const mediaType =
        detected ||
        candidate.mimeType ||
        (hint.includes("video") ? "video/mp4" : "image/png");
      media.push({ data, mediaType });
    }
    return media;
  }

  #pollTarget(response, json) {
    const body = json && typeof json === "object" ? json : {};
    const fromBody =
      body.status_url || body.statusUrl || body.poll_url || body.pollUrl || body.location;
    const fromHeader = response.headers.get("location");
    const status = String(body.status || body.state || "").toLowerCase();
    const pending = ["pending", "queued", "running", "in_progress", "processing"].includes(status);
    if (fromBody) return String(fromBody);
    if (pending && fromHeader) return fromHeader;
    if (pending && body.url && /^https?:\/\//i.test(String(body.url))) return String(body.url);
    if (pending && body.request_id && body.output_url === undefined) {
      return `${this.baseUrl}/v1/genai/${String(body.model || "").replace(/^\/+/, "")}/${body.request_id}`;
    }
    return null;
  }

  async #report(progress, total, message) {
    if (typeof this.onProgress !== "function") return;
    try {
      await this.onProgress({ progress, total, message });
    } catch {
      // Progress reporting must never break the generation.
    }
  }

  async #poll(url, initialJson) {
    const deadline = Date.now() + this.timeoutMs;
    const started = Date.now();
    let current = initialJson;
    let attempts = 0;

    while (Date.now() < deadline && attempts < 1200) {
      attempts += 1;
      const candidates = collectMediaCandidates(current);
      if (candidates.length) {
        const media = await this.#resolveCandidates(candidates);
        if (media.length) return { media, json: current };
      }

      const status = String(current?.status || current?.state || "").toLowerCase();
      if (["failed", "error", "cancelled", "canceled"].includes(status)) {
        throw new NimError(`NVIDIA NIM job failed: ${current?.detail || current?.message || status}`, {
          details: JSON.stringify(current).slice(0, 2000),
        });
      }
      if (["completed", "complete", "done", "succeeded", "success", "finished"].includes(status)) {
        throw new NimError("NVIDIA NIM job finished but the response contained no media data", {
          details: JSON.stringify(current).slice(0, 2000),
        });
      }

      const elapsed = Math.round((Date.now() - started) / 1000);
      await this.#report(attempts, undefined, `Waiting for the NVIDIA NIM job (${elapsed}s elapsed)...`);

      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      const response = await this.#send(url, { method: "GET", headers: this.headers() });
      if (!response.ok) {
        const details = (await response.text()).slice(0, 1000);
        throw new NimError(`Polling failed (HTTP ${response.status})`, {
          status: response.status,
          details,
          hint: httpHint(response.status, details, { url }),
        });
      }
      const read = await this.#readResponse(response);
      if (read.media.length) return { media: read.media, json: current };
      current = read.json || current;
    }
    throw new NimError("Timed out while waiting for the NVIDIA NIM job to finish");
  }

  async post(model, body, { endpoint, onProgress } = {}) {
    const target = resolveEndpoint(model, { endpoint, baseUrl: this.baseUrl });
    // Self-hosted NIM /v1/infer routes select the served model via "model".
    const payload = target.infer ? { ...body, model: body.model ?? model } : body;

    if (onProgress) this.onProgress = onProgress;

    const response = await this.#send(target.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const details = (await response.text()).slice(0, 2000);
      throw new NimError(
        `NVIDIA NIM request failed with HTTP ${response.status} (POST ${target.url})`,
        {
          status: response.status,
          details,
          hint: httpHint(response.status, details, { url: target.url, model }),
        },
      );
    }

    const read = await this.#readResponse(response);
    if (read.media.length) return { media: read.media, json: read.json };

    const finishReason = finishReasonFor(read.json);
    const warning = finishReason ? contentFilterWarning(finishReason) : null;

    const status = String(read.json?.status || read.json?.state || "").toLowerCase();
    const pending = ["pending", "queued", "running", "in_progress", "processing"].includes(status);
    const pollUrl = this.#pollTarget(response, read.json);
    if (pending && pollUrl) return this.#poll(pollUrl, read.json);

    const candidates = collectMediaCandidates(read.json);
    if (candidates.length) {
      const media = await this.#resolveCandidates(candidates);
      // CONTENT_FILTERED still carries NVIDIA's placeholder JPEG. Return it so
      // the caller can show it, but attach the warning instead of failing.
      if (media.length) return { media, json: read.json, warning };
    }

    if (finishReason) {
      throw new NimError(`NVIDIA NIM did not return a usable image (finishReason: ${finishReason}).`, {
        details: JSON.stringify(read.json).slice(0, 500),
        hint: contentFilterWarning(finishReason),
      });
    }

    if (pollUrl) return this.#poll(pollUrl, read.json);

    if (read.raw) {
      throw new NimError("NVIDIA NIM returned an unexpected non-JSON response", {
        details: read.raw.slice(0, 500),
      });
    }
    throw new NimError("NVIDIA NIM response contained no image or video data", {
      details: JSON.stringify(read.json).slice(0, 2000),
    });
  }

  async generateImage(params, defaults = {}, options = {}) {
    const info = modelInfo(params.model);
    if (info?.kind === "video") {
      throw new NimError(`"${params.model}" generates videos - use generate_video instead.`);
    }
    const built =
      info?.bodyStyle === "cosmos"
        ? buildCosmosImageBody(params, defaults, info)
        : buildImageBody(params, defaults, info);
    const { body, dropped, clamped } = applyModelSchema(built, { ...(info || {}), id: params.model });
    const result = await this.post(params.model, body, options);
    return { ...result, dropped, clamped };
  }

  async generateVideo(params, defaults = {}, options = {}) {
    const info = modelInfo(params.model);
    if (info?.kind === "image") {
      throw new NimError(`"${params.model}" generates images - use generate_image instead.`);
    }
    const built = buildVideoBody(params, defaults, info);
    const { body, dropped, clamped } = applyModelSchema(built, { ...(info || {}), id: params.model });
    const result = await this.post(params.model, body, options);
    return { ...result, dropped, clamped };
  }
}

export function suggestFileName(kind, mediaType, index = 0, stamp = new Date()) {
  const iso = stamp.toISOString().replace(/[:.]/g, "-");
  return `${kind}-${iso}${index ? `-${index + 1}` : ""}.${extensionFor(mediaType, kind === "video" ? "mp4" : "png")}`;
}

export function resolveOutputPath(outputDir, fileName) {
  return path.isAbsolute(fileName) ? fileName : path.join(outputDir, fileName);
}
