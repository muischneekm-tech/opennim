import path from "node:path";

export class NimError extends Error {
  constructor(message, { status, details } = {}) {
    super(message);
    this.name = "NimError";
    this.status = status;
    this.details = details;
  }
}

const BASE64_KEYS = new Set([
  "base64",
  "b64_json",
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

export function buildImageBody(params, defaults = {}) {
  const body = {
    prompt: params.prompt,
    mode: params.mode ?? defaults.mode ?? "text-to-image",
    n: params.count ?? defaults.n ?? 1,
    width: params.width ?? defaults.width ?? 1024,
    height: params.height ?? defaults.height ?? 1024,
    cfg_scale: params.cfg_scale ?? defaults.cfg_scale ?? 7,
    steps: params.steps ?? defaults.steps ?? 30,
  };
  if (params.negative_prompt) body.negative_prompt = params.negative_prompt;
  if (params.seed !== undefined && params.seed !== null) body.seed = params.seed;
  if (params.extra_body && typeof params.extra_body === "object") Object.assign(body, params.extra_body);
  return body;
}

export function buildVideoBody(params, defaults = {}) {
  const body = {
    prompt: params.prompt,
    num_frames: params.num_frames ?? defaults.num_frames ?? 121,
    fps: params.fps ?? defaults.fps ?? 16,
  };
  const mode = params.mode ?? defaults.mode ?? null;
  if (mode) body.mode = mode;
  const resolution = params.resolution ?? defaults.resolution ?? null;
  if (resolution) body.resolution = resolution;
  if (params.width !== undefined && params.width !== null) body.width = params.width;
  if (params.height !== undefined && params.height !== null) body.height = params.height;
  if (params.seed !== undefined && params.seed !== null) body.seed = params.seed;
  if (params.extra_body && typeof params.extra_body === "object") Object.assign(body, params.extra_body);
  return body;
}

export class NimClient {
  constructor({
    baseUrl = "https://ai.api.nvidia.com",
    apiKey,
    fetchImpl = globalThis.fetch,
    timeoutMs = 10 * 60 * 1000,
    pollIntervalMs = 5000,
  } = {}) {
    if (!apiKey) throw new Error("NVIDIA API key is missing");
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
  }

  headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, image/*, video/*",
      ...extra,
    };
  }

  async #send(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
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
    if (url.startsWith(this.baseUrl)) headers.Authorization = `Bearer ${this.apiKey}`;
    const response = await this.#send(url, { method: "GET", headers });
    if (!response.ok) {
      throw new NimError(`Could not download generated media (${response.status})`, {
        status: response.status,
        details: (await response.text()).slice(0, 1000),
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

  async #poll(url, initialJson) {
    const deadline = Date.now() + this.timeoutMs;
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

      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      const response = await this.#send(url, { method: "GET", headers: this.headers() });
      if (!response.ok) {
        throw new NimError(`Polling failed (${response.status})`, {
          status: response.status,
          details: (await response.text()).slice(0, 1000),
        });
      }
      const read = await this.#readResponse(response);
      if (read.media.length) return { media: read.media, json: current };
      current = read.json || current;
    }
    throw new NimError("Timed out while waiting for the NVIDIA NIM job to finish");
  }

  async post(model, body, { endpoint } = {}) {
    const target = endpoint
      ? endpoint.startsWith("http")
        ? endpoint
        : `${this.baseUrl}/${endpoint.replace(/^\/+/, "")}`
      : `${this.baseUrl}/v1/genai/${String(model).replace(/^\/+/, "")}`;

    const response = await this.#send(target, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const details = (await response.text()).slice(0, 2000);
      throw new NimError(`NVIDIA NIM request failed with HTTP ${response.status}`, {
        status: response.status,
        details,
      });
    }

    const read = await this.#readResponse(response);
    if (read.media.length) return { media: read.media, json: read.json };

    const status = String(read.json?.status || read.json?.state || "").toLowerCase();
    const pending = ["pending", "queued", "running", "in_progress", "processing"].includes(status);
    const pollUrl = this.#pollTarget(response, read.json);
    if (pending && pollUrl) return this.#poll(pollUrl, read.json);

    const candidates = collectMediaCandidates(read.json);
    if (candidates.length) {
      const media = await this.#resolveCandidates(candidates);
      if (media.length) return { media, json: read.json };
    }

    if (pollUrl) return this.#poll(pollUrl, read.json);

    if (read.raw) {
      throw new NimError("NVIDIA NIM returned an unexpected non-JSON response", { details: read.raw.slice(0, 500) });
    }
    throw new NimError("NVIDIA NIM response contained no image or video data", {
      details: JSON.stringify(read.json).slice(0, 2000),
    });
  }

  async generateImage(params, defaults = {}, options = {}) {
    const body = buildImageBody(params, defaults);
    return this.post(params.model, body, options);
  }

  async generateVideo(params, defaults = {}, options = {}) {
    const body = buildVideoBody(params, defaults);
    return this.post(params.model, body, options);
  }
}

export function suggestFileName(kind, mediaType, index = 0, stamp = new Date()) {
  const iso = stamp.toISOString().replace(/[:.]/g, "-");
  return `${kind}-${iso}${index ? `-${index + 1}` : ""}.${extensionFor(mediaType, kind === "video" ? "mp4" : "png")}`;
}

export function resolveOutputPath(outputDir, fileName) {
  return path.isAbsolute(fileName) ? fileName : path.join(outputDir, fileName);
}
