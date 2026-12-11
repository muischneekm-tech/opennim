import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyModelSchema,
  buildImageBody,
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

  // Retired models must not be advertised any more.
  assert.equal(modelInfo("black-forest-labs/flux.1-dev"), null);
  assert.equal(modelInfo("nvidia/cosmos3-nano"), null);
  assert.equal(modelInfo("nvidia/cosmos-predict2.5"), null);

  const ids = listModels().map((entry) => entry.id);
  assert.ok(ids.includes("black-forest-labs/flux.2-klein-4b"));
  assert.ok(!ids.includes("nvidia/cosmos3-nano"));
});

/* --------------------------------------------------------------- routing --- */

test("resolveEndpoint uses the cloud model paths on api.nvidia.com", () => {
  const flux = resolveEndpoint("black-forest-labs/flux.2-klein-4b", { baseUrl: "https://ai.api.nvidia.com/" });
  assert.equal(flux.url, "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.2-klein-4b");
  assert.equal(flux.infer, false);
  assert.equal(flux.selfHosted, false);
});

test("resolveEndpoint switches to /v1/infer for a self-hosted base URL", () => {
  const flux = resolveEndpoint("black-forest-labs/flux.2-klein-4b", { baseUrl: "http://localhost:8000" });
  assert.equal(flux.url, "http://localhost:8000/v1/infer");
  assert.equal(flux.infer, true);
  assert.equal(flux.selfHosted, true);

  const unknown = resolveEndpoint("my/custom-model", { baseUrl: "http://192.168.1.50:8000" });
  assert.equal(unknown.url, "http://192.168.1.50:8000/v1/infer");
});

test("resolveEndpoint honours explicit endpoints", () => {
  const pathOnly = resolveEndpoint("black-forest-labs/flux.2-klein-4b", {
    baseUrl: "https://ai.api.nvidia.com",
    endpoint: "/v1/genai/custom",
  });
  assert.equal(pathOnly.url, "https://ai.api.nvidia.com/v1/genai/custom");
  assert.equal(pathOnly.infer, false);

  const fullUrl = resolveEndpoint("black-forest-labs/flux.2-klein-4b", {
    baseUrl: "https://ai.api.nvidia.com",
    endpoint: "http://localhost:9000/v1/infer",
  });
  assert.equal(fullUrl.url, "http://localhost:9000/v1/infer");
  assert.equal(fullUrl.infer, true);
  assert.equal(fullUrl.selfHosted, true);

  const inferPath = resolveEndpoint("black-forest-labs/flux.2-klein-4b", {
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
  assert.equal(isInferEndpoint("/v1/genai/black-forest-labs/flux.2-klein-4b"), false);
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
    image_url: "https://example.com/image.png",
  });
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].kind, "base64");
  assert.equal(candidates[1].kind, "url");
});

test("detectMediaType recognises png and jpg", () => {
  assert.equal(detectMediaType(PNG_BYTES), "image/png");
  assert.equal(extensionFor("image/png"), "png");
  assert.equal(extensionFor("image/jpeg"), "jpg");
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

test("NimClient handles binary image responses", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } }),
  });

  const { media } = await client.generateImage({ prompt: "a cat", model: "black-forest-labs/flux.2-klein-4b" });
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "image/png");
  assert.deepEqual(media[0].data, PNG_BYTES);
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
    () => client.generateImage({ prompt: "x", model: "black-forest-labs/flux.2-klein-4b" }),
    (error) => {
      assert.equal(error.status, 404);
      assert.match(error.message, /POST https:\/\/ai\.api\.nvidia\.com\/v1\/genai\/black-forest-labs\/flux\.2-klein-4b/);
      assert.match(error.hint, /build\.nvidia\.com/);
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
      return jsonResponse({ artifacts: [{ base64: PNG_BYTES.toString("base64"), finishReason: "SUCCESS" }] });
    },
  });

  const { media } = await client.generateImage({
    prompt: "a cat",
    model: "black-forest-labs/flux.2-klein-4b",
  });
  assert.equal(captured.url, "http://localhost:8000/v1/infer");
  assert.equal(captured.body.model, "black-forest-labs/flux.2-klein-4b");
  assert.equal(captured.headers.Authorization, undefined);
  assert.equal(media.length, 1);
});

test("NimClient uses an explicit endpoint override", async () => {
  let captured;
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body) };
      return jsonResponse({ artifacts: [{ base64: PNG_BYTES.toString("base64"), finishReason: "SUCCESS" }] });
    },
  });

  await client.generateImage(
    { prompt: "a cat", model: "black-forest-labs/flux.2-klein-4b" },
    {},
    { endpoint: "/v1/genai/custom" },
  );
  assert.equal(captured.url, "https://ai.api.nvidia.com/v1/genai/custom");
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
    () => client.generateImage({ prompt: "x", model: "black-forest-labs/flux.2-klein-4b" }),
    (error) => {
      assert.ok(error instanceof NimError);
      assert.match(error.message, /Could not reach the NIM endpoint/);
      assert.match(error.message, /ECONNREFUSED/);
      assert.match(error.hint, /base_url/);
      return true;
    },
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

  const { media } = await client.generateImage({ prompt: "x", model: "black-forest-labs/flux.2-klein-4b" });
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

  await client.generateImage({ prompt: "x", model: "black-forest-labs/flux.2-klein-4b" });
  assert.ok(updates.length >= 1, "no progress notification was sent");
  assert.match(updates[0].message, /Waiting for the NVIDIA NIM job/);
});
