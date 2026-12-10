import test from "node:test";
import assert from "node:assert/strict";
import {
  buildImageBody,
  buildVideoBody,
  collectMediaCandidates,
  detectMediaType,
  extensionFor,
  NimClient,
  NimError,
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

test("buildImageBody applies defaults and overrides", () => {
  const body = buildImageBody({ prompt: "a cat", count: 2, seed: 42 }, { width: 512, height: 512 });
  assert.equal(body.prompt, "a cat");
  assert.equal(body.mode, "text-to-image");
  assert.equal(body.n, 2);
  assert.equal(body.width, 512);
  assert.equal(body.height, 512);
  assert.equal(body.seed, 42);
  assert.equal(body.negative_prompt, undefined);
});

test("buildVideoBody keeps optional fields out unless set", () => {
  const body = buildVideoBody({ prompt: "a flying car" }, { num_frames: 61, fps: 24 });
  assert.equal(body.prompt, "a flying car");
  assert.equal(body.num_frames, 61);
  assert.equal(body.fps, 24);
  assert.equal(body.mode, undefined);
  assert.equal(body.resolution, undefined);
});

test("collectMediaCandidates finds base64 artifacts and urls", () => {
  const candidates = collectMediaCandidates({
    artifacts: [{ base64: PNG_BYTES.toString("base64") }],
    video_url: "https://example.com/clip.mp4",
  });
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].kind, "base64");
  assert.equal(candidates[1].kind, "url");
});

test("detectMediaType recognises png and mp4", () => {
  assert.equal(detectMediaType(PNG_BYTES), "image/png");
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
  assert.equal(detectMediaType(mp4), "video/mp4");
  assert.equal(extensionFor("video/mp4"), "mp4");
});

test("NimClient generates an image from a base64 artifact response", async () => {
  let captured;
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse({ artifacts: [{ base64: PNG_BYTES.toString("base64") }] });
    },
  });

  const { media } = await client.generateImage({ prompt: "a cat", model: "black-forest-labs/flux.1-dev" });
  assert.equal(captured.url, "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev");
  assert.equal(captured.init.headers.Authorization, "Bearer nvapi-test");
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "image/png");
  assert.deepEqual(media[0].data, PNG_BYTES);
});

test("NimClient handles binary video responses", async () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } }),
  });

  const { media } = await client.generateVideo({ prompt: "a flying car", model: "nvidia/cosmos-predict2.5" });
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "video/mp4");
  assert.deepEqual(media[0].data, mp4);
});

test("NimClient surfaces HTTP errors", async () => {
  const client = new NimClient({
    apiKey: "nvapi-test",
    fetchImpl: async () => jsonResponse({ detail: "invalid api key" }, { status: 401 }),
  });

  await assert.rejects(
    () => client.generateImage({ prompt: "x", model: "black-forest-labs/flux.1-dev" }),
    (error) => {
      assert.ok(error instanceof NimError);
      assert.equal(error.status, 401);
      assert.match(error.details, /invalid api key/);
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

  const { media } = await client.generateVideo({ prompt: "x", model: "nvidia/cosmos-predict2.5" });
  assert.equal(calls, 2);
  assert.equal(media.length, 1);
  assert.equal(media[0].mediaType, "image/png");
});
