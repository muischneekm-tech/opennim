import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyModelSchema,
  buildCosmosImageBody,
  buildImageBody,
  buildVideoBody,
  collectMediaCandidates,
  detectMediaType,
  extensionFor,
  isCloudBaseUrl,
  isInferEndpoint,
  isLocalBaseUrl,
  listModels,
  modelInfo,
  MODELS,
  NimClient,
  NimError,
  readImageAsDataUri,
  resolveEndpoint,
} from "../src/nim.js";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers || {}) },
  });
}

/* ------------------------------------------------------------- registry --- */

test("the model registry contains the endpoints verified on ai.api.nvidia.com", () => {
  assert.equal(modelInfo("black-forest-labs/flux.2-klein-4b").endpoint, "/v1/genai/black-forest-labs/flux.2-klein-4b");
  assert.equal(modelInfo("black-forest-labs/flux-3-image-klein").endpoint, "/v1/genai/black-forest-labs/flux-3-image-klein");
  assert.equal(modelInfo("nvidia/cosmos3-nano").endpoint, "/v1/cosmos/nvidia/cosmos3-nano");

  // Retired models must not be advertised any more.
  assert.equal(modelInfo("black-forest-labs/flux.1-dev"), null);
  assert.equal(modelInfo("nvidia/cosmos-predict2.5"), null);

  const ids = listModels().map((entry) => entry.id);
  assert.ok(ids.includes("nvidia/cosmos3-nano"));
});

/* --------------------------------------------------------------- routing --- */

test("resolveEndpoint uses the cloud model paths on api.nvidia.com", () => {
  const cosmos = resolveEndpoint("nvidia/cosmos3-nano", { baseUrl: "https://ai.api.nvidia.com/" });
  assert.equal(cosmos.url, "https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano");
  assert.equal(cosmos.infer, false);
  assert.equal(cosmos.selfHosted, false);

  const flux = resolveEndpoint("black-forest-labs/flux.2-klein-4b", {
    baseUrl: "https://ai.api.nvidia.com",
  });
  assert.equal(flux.url, "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.2-klein-4b");
});

test("resolveEndpoint switches to /v1/infer for a self-hosted base URL", () => {
  const cosmos = resolveEndpoint("nvidia/cosmos3-nano", { baseUrl: "http://localhost:8000" });
  assert.equal(cosmos.url, "http://localhost:8000/v1/infer");
  assert.equal(cosmos.infer, true);
  assert.equal(cosmos.selfHosted, true);

  const unknown = resolveEndpoint("my/custom-model", { baseUrl: "http://192.168.1.50:8000" });
  assert.equal(unknown.url, "http://192.168.1.50:8000/v1/infer");
});

test("resolveEndpoint honours explicit endpoints", () => {
  const pathOnly = resolveEndpoint("nvidia/cosmos3-nano", {
    baseUrl: "https://ai.api.nvidia.com",
    endpoint: "/v1/cosmos/custom",
  });
  assert.equal(pathOnly.url, "https://ai.api.nvidia.com/v1/cosmos/custom");
  assert.equal(pathOnly.infer, false);

  const fullUrl = resolveEndpoint("nvidia/cosmos3-nano", {
    baseUrl: "https://ai.api.nvidia.com",
    endpoint: "http://localhost:9000/v1/infer",
  });
  assert.equal(fullUrl.url, "http://localhost:9000/v1/infer");
  assert.equal(fullUrl.infer, true);
  assert.equal(fullUrl.selfHosted, true);

  const inferPath = resolveEndpoint("nvidia/cosmos3-nano", {
    baseUrl: "http://localhost:8000",
    endpoint: "/v1/infer/",
  });
  assert.equal(inferPath.url, "http://localhost:8000/v1/infer/");
  assert.equal(inferPath.infer, true);
});

test("base URL helpers distinguish cloud, local and infer endpoints", () => {
  assert.equal(isCloudBaseUrl("https://ai.api.nvidia.com"), true);
  assert.equal(isCloudBaseUrl("https://integrate.api.nvidia.com"), true);
  assert.equal(isCloudBaseUrl("http://localhost:8000"), false);
  assert.equal(isLocalBaseUrl("http://localhost:8000"), true);
  assert.equal(isLocalBaseUrl("http://127.0.0.1:8000"), true);
  assert.equal(isLocalBaseUrl("https://example.com"), false);
  assert.equal(isInferEndpoint("http://localhost:8000/v1/infer"), true);
  assert.equal(isInferEndpoint("/v1/infer"), true);
  assert.equal(isInferEndpoint("/v1/cosmos/nvidia/cosmos3-nano"), false);
});

test("the image body only contains fields the model accepts", () => {
  const info = modelInfo("black-forest-labs/flux.2-klein-4b");
  const body = buildImageBody({ prompt: "a cat", count: 2, seed: 42, negative_prompt: "blurry" }, {}, info);
  assert.equal(body.prompt, "a cat");
  assert.equal(body.samples, 2);
  // "mode", "n" and "seed" are rejected by the API with HTTP 422.
  assert.equal(body.mode, undefined);
  assert.equal(body.n, undefined);
  assert.equal(body.seed, undefined);
  assert.equal(body.negative_prompt, undefined);

  const { body: cleaned, dropped, clamped } = applyModelSchema(body, info);
  assert.equal(cleaned.seed, undefined);
  // samples=2 is not supported - the value is clamped instead of failing.
  assert.equal(cleaned.samples, 1);
  assert.ok(clamped.some((entry) => entry.startsWith("samples:")));
});

test("unsupported fields are dropped instead of breaking the request", () => {
  const info = modelInfo("black-forest-labs/flux.2-klein-4b");
  const { body, dropped } = applyModelSchema(
    { prompt: "x", seed: 42, negative_prompt: "blurry", nonsense: true },
    info,
  );
  assert.equal(body.seed, undefined);
  assert.equal(body.negative_prompt, undefined);
  assert.equal(body.nonsense, undefined);
  assert.ok(dropped.includes("seed"));
  assert.ok(dropped.includes("negative_prompt"));
  assert.ok(dropped.includes("nonsense"));
});

test("applyModelSchema clamps invalid values instead of sending them", () => {
  const info = modelInfo("black-forest-labs/flux.2-klein-4b");
  const { body, clamped } = applyModelSchema({ prompt: "x", steps: 99, cfg_scale: 7 }, info);
  assert.equal(body.steps, 4);
  // FLUX.2 rejects cfg_scale > 1 with HTTP 422, so a stale config value is clamped.
  assert.equal(body.cfg_scale, 1);
  assert.ok(clamped.some((entry) => entry.startsWith("steps:")));
  assert.ok(clamped.some((entry) => entry.startsWith("cfg_scale:")));
});

test("applyModelSchema still rejects values that cannot be repaired", () => {
  const info = { allowed: new Set(["prompt", "resolution"]), constraints: { resolution: { values: ["720"] } } };
  assert.throws(
    () => applyModelSchema({ prompt: "x", resolution: "not-a-resolution" }, { ...info, id: "x" }),
    (error) => {
      assert.ok(error instanceof NimError);
      assert.match(error.message, /resolution/);
      return true;
    },
  );
});

test("buildVideoBody uses the cosmos model_mode contract", () => {
  const info = modelInfo("nvidia/cosmos3-nano");
  const body = buildVideoBody({ prompt: "a flying car" }, {}, info);
  assert.equal(body.model_mode, "text2video");
  assert.equal(body.prompt, "a flying car");
  assert.equal(body.resolution, "720");
  assert.equal(body.num_frames, 189);
  assert.equal(body.fps, 24);
  assert.equal(body.num_inference_steps, 35);
  assert.equal(body.input_reference, undefined);
  assert.equal(body.mode, undefined);
});

test("buildVideoBody switches to image2video when an image is given", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-image-"));
  const imageFile = path.join(dir, "start.png");
  fs.writeFileSync(imageFile, PNG_BYTES);

  const info = modelInfo("nvidia/cosmos3-nano");
  const body = buildVideoBody({ prompt: "zoom in", image_path: imageFile }, {}, info);
  assert.equal(body.model_mode, "image2video");
  assert.ok(body.input_reference.startsWith("data:image/png;base64,"));
});

test("buildCosmosImageBody uses the text2image mode without video fields", () => {
  const info = modelInfo("nvidia/cosmos3-nano");
  const body = buildCosmosImageBody({ prompt: "a red apple" }, {}, info);
  assert.equal(body.model_mode, "text2image");
  assert.equal(body.prompt, "a red apple");
  assert.equal(body.resolution, "720_1_1");
  assert.equal(body.num_frames, undefined);
  assert.equal(body.fps, undefined);
});

test("readImageAsDataUri rejects files that are not images", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-image-"));
  const file = path.join(dir, "note.txt");
  fs.writeFileSync(file, "hello");
  assert.throws(() => readImageAsDataUri(file), /not a supported image file/);
  assert.throws(() => readImageAsDataUri(path.join(dir, "missing.png")), /Could not read/);
});

/* ------------------------------------------------------------ candidates --- */

test("collectMediaCandidates finds base64 artifacts and urls", () => {
  const candidates = collectMediaCandidates({
    artifacts: [{ base64: PNG_BYTES.toString("base64") }],
    video_url: "https://example.com/clip.mp4",
  });
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].kind, "base64");
  assert.equal(candidates[1].kind, "url");
});

test("collectMediaCandidates understands the cosmos b64_video field", () => {
  const candidates = collectMediaCandidates({ b64_video: PNG_BYTES.toString("base64") });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].kind, "base64");
});

test("detectMediaType recognises png and mp4", () => {
  assert.equal(detectMediaType(PNG_BYTES), "image/png");
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
  assert.equal(detectMediaType(mp4), "video/mp4");
  assert.equal(extensionFor("video/mp4"), "mp4");
});

/* ---------------------------------------------------------------- client --- */

test("NimClient generates an image from a base64 artifact response", async () => {
  let captured;
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({ artifacts: [{ base64: PNG_BYTES.toString("base64"), finishReason: "SUCCESS" }] });
    },
  });

  const { media } = await client.generateImage({
    prompt: "a cat",
    model: "black-forest-labs/flux.2-klein-4b",
  });
  assert.equal(captured.url, "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.2-klein-4b");
  assert.equal(captured.init.headers.Authorization, "Bearer nvapi-test");
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "image/png");
  assert.deepEqual(media[0].data, PNG_BYTES);
});

test("NimClient posts videos to the cosmos endpoint", async () => {
  let captured;
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body) };
      return new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } });
    },
  });

  const { media } = await client.generateVideo({ prompt: "a flying car", model: "nvidia/cosmos3-nano" });
  assert.equal(captured.url, "https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano");
  assert.equal(captured.body.model_mode, "text2video");
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "video/mp4");
  assert.deepEqual(media[0].data, mp4);
});

test("NimClient handles binary video responses", async () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } }),
  });

  const { media } = await client.generateVideo({ prompt: "a flying car", model: "nvidia/cosmos3-nano" });
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "video/mp4");
  assert.deepEqual(media[0].data, mp4);
});

test("NimClient surfaces HTTP errors with a hint", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => jsonResponse({ detail: "invalid api key" }, { status: 401 }),
  });

  await assert.rejects(
    () => client.generateImage({ prompt: "x", model: "black-forest-labs/flux.2-klein-4b" }),
    (error) => {
      assert.ok(error instanceof NimError);
      assert.equal(error.status, 401);
      assert.match(error.details, /invalid api key/);
      assert.match(error.hint, /configure_nvidia_nim/);
      return true;
    },
  );
});

test("NimClient explains that a model is not enabled for the account", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () =>
      jsonResponse(
        { status: 404, title: "Not Found", detail: "Function 'abc': Not found for account 'xyz'" },
        { status: 404 },
      ),
  });

  await assert.rejects(
    () => client.generateImage({ prompt: "x", model: "stabilityai/stable-diffusion-3-medium" }),
    (error) => {
      assert.equal(error.status, 404);
      assert.match(error.hint, /build\.nvidia\.com/);
      return true;
    },
  );
});

test("NimClient returns the CONTENT_FILTERED placeholder with a warning", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () =>
      jsonResponse({ artifacts: [{ base64: PNG_BYTES.toString("base64"), finishReason: "CONTENT_FILTERED" }] }),
  });

  const { media, warning } = await client.generateImage({
    prompt: "x",
    model: "black-forest-labs/flux.2-klein-4b",
  });
  assert.equal(media.length, 1);
  assert.match(warning, /safety filter/);
  assert.match(warning, /placeholder/);
});

test("NimClient reports CONTENT_FILTERED as an error when no placeholder is returned", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => jsonResponse({ artifacts: [{ finishReason: "CONTENT_FILTERED" }] }),
  });

  await assert.rejects(
    () => client.generateImage({ prompt: "x", model: "black-forest-labs/flux.2-klein-4b" }),
    (error) => {
      assert.ok(error instanceof NimError);
      assert.match(error.message, /CONTENT_FILTERED/);
      assert.match(error.hint, /safety filter/);
      return true;
    },
  );
});

test("NimClient explains a 404 page-not-found with the build.nvidia.com hint", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => new Response("404 page not found", { status: 404 }),
  });

  await assert.rejects(
    () => client.generateVideo({ prompt: "x", model: "nvidia/cosmos3-nano" }),
    (error) => {
      assert.equal(error.status, 404);
      assert.match(error.message, /POST https:\/\/ai\.api\.nvidia\.com\/v1\/cosmos\/nvidia\/cosmos3-nano/);
      assert.match(error.hint, /build\.nvidia\.com/);
      assert.match(error.hint, /cosmos3-nano/);
      assert.match(error.hint, /\/v1\/infer/);
      return true;
    },
  );
});

test("NimClient posts to /v1/infer for a self-hosted NIM without a key", async () => {
  let captured;
  const client = new NimClient({
    baseUrl: "http://localhost:8000",
    fetchImpl: async (url, init) => {
      captured = { url, headers: init.headers, body: JSON.parse(init.body) };
      return jsonResponse({ b64_video: PNG_BYTES.toString("base64") });
    },
  });

  const { media } = await client.generateVideo({
    prompt: "a flying car",
    model: "nvidia/cosmos3-nano",
  });
  assert.equal(captured.url, "http://localhost:8000/v1/infer");
  assert.equal(captured.body.model, "nvidia/cosmos3-nano");
  assert.equal(captured.body.model_mode, "text2video");
  assert.equal(captured.headers.Authorization, undefined);
  assert.equal(media.length, 1);
});

test("NimClient uses an explicit endpoint override", async () => {
  let captured;
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body) };
      return jsonResponse({ b64_image: PNG_BYTES.toString("base64") });
    },
  });

  await client.generateImage(
    { prompt: "a cat", model: "nvidia/cosmos3-nano" },
    {},
    { endpoint: "/v1/cosmos/custom" },
  );
  assert.equal(captured.url, "https://ai.api.nvidia.com/v1/cosmos/custom");
});

test("NimClient still requires an API key for the cloud API", () => {
  assert.throws(
    () => new NimClient({ baseUrl: "https://ai.api.nvidia.com" }),
    /API key is missing/,
  );
});

test("NimClient wraps connection failures in a NimError", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => {
      const error = new TypeError("fetch failed");
      error.cause = { code: "ECONNREFUSED" };
      throw error;
    },
  });

  await assert.rejects(
    () => client.generateVideo({ prompt: "x", model: "nvidia/cosmos3-nano" }),
    (error) => {
      assert.ok(error instanceof NimError);
      assert.match(error.message, /Could not reach the NIM endpoint/);
      assert.match(error.message, /ECONNREFUSED/);
      assert.match(error.message, /\/v1\/cosmos\/nvidia\/cosmos3-nano/);
      assert.match(error.hint, /base_url/);
      return true;
    },
  );
});

test("NimClient explains the self-hosted /v1/infer route on 404", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    baseUrl: "http://localhost:8000",
    fetchImpl: async () => new Response("404 page not found", { status: 404 }),
  });

  await assert.rejects(
    () => client.generateVideo({ prompt: "x", model: "nvidia/cosmos3-nano" }),
    (error) => {
      assert.equal(error.status, 404);
      assert.match(error.message, /POST http:\/\/localhost:8000\/v1\/infer/);
      assert.match(error.hint, /Self-hosted NIM/);
      assert.match(error.hint, /\/v1\/infer/);
      return true;
    },
  );
});

test("NimClient can generate an image with the cosmos model", async () => {
  let captured;
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body) };
      return jsonResponse({ b64_image: PNG_BYTES.toString("base64") });
    },
  });

  const { media } = await client.generateImage({
    prompt: "a red apple",
    model: "nvidia/cosmos3-nano",
  });
  assert.equal(captured.url, "https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano");
  assert.equal(captured.body.model_mode, "text2image");
  assert.equal(captured.body.num_frames, undefined);
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "image/png");
});

test("NimClient refuses to mix image and video models", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => {
      throw new Error("must not send a request");
    },
  });

  await assert.rejects(
    () => client.generateVideo({ prompt: "x", model: "black-forest-labs/flux.2-klein-4b" }),
    /use generate_image/,
  );
});

test("NimClient polls asynchronous jobs until media is ready", async () => {
  let calls = 0;
  const client = new NimClient({
    apiKey: "nvapi-test",
    pollIntervalMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ status: "running", status_url: "https://ai.api.nvidia.com/jobs/1" });
      return jsonResponse({ status: "completed", artifacts: [{ base64: PNG_BYTES.toString("base64") }] });
    },
  });

  const { media } = await client.generateVideo({ prompt: "x", model: "nvidia/cosmos3-nano" });
  assert.equal(calls, 2);
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "image/png");
});

test("NimClient reports progress while polling", async () => {
  const updates = [];
  let calls = 0;
  const client = new NimClient({
    apiKey: "nvapi-test",
    pollIntervalMs: 1,
    onProgress: async (update) => {
      updates.push(update);
    },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ status: "running", status_url: "https://ai.api.nvidia.com/jobs/1" });
      return jsonResponse({ status: "completed", artifacts: [{ base64: PNG_BYTES.toString("base64") }] });
    },
  });

  await client.generateVideo({ prompt: "x", model: "nvidia/cosmos3-nano" });
  assert.ok(updates.length >= 1, "no progress notification was sent");
  assert.match(updates[0].message, /Waiting for the NVIDIA NIM job/);
});
