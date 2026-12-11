import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath, loadConfig, maskKey, saveConfig } from "../src/config.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-media-config-"));
process.env.NIM_MEDIA_CONFIG_DIR = tempDir;

test("config round trip keeps the api key and model defaults", async () => {
  const config = await loadConfig();
  assert.equal(config.baseUrl, "https://ai.api.nvidia.com");
  assert.equal(config.apiKey, null);
  assert.equal(config.imageModel, "black-forest-labs/flux.2-klein-4b");
  assert.equal(config.videoModel, "nvidia/cosmos3-nano");
  assert.deepEqual(config.imageDefaults, {});
  assert.deepEqual(config.videoDefaults, {});

  config.apiKey = "nvapi-1234567890";
  config.imageModel = "acme/custom-image-model";
  const file = await saveConfig(config);
  assert.equal(file, configPath());

  const reloaded = await loadConfig();
  assert.equal(reloaded.apiKey, "nvapi-1234567890");
  // Unknown (custom) model ids are not replaced - only retired ones are.
  assert.equal(reloaded.imageModel, "acme/custom-image-model");
  assert.equal(reloaded.videoModel, "nvidia/cosmos3-nano");
});

test("old config files are migrated to the current models and valid defaults", async () => {
  await saveConfig({
    baseUrl: "https://ai.api.nvidia.com",
    apiKey: "nvapi-stale",
    imageModel: "black-forest-labs/flux.1-dev",
    videoModel: "nvidia/cosmos-predict2.5",
    imageEndpoint: null,
    videoEndpoint: null,
    outputDir: null,
    imageDefaults: { width: 1024, height: 1024, steps: 30, cfg_scale: 7, mode: "text-to-image" },
    videoDefaults: {
      resolution: "720p",
      num_frames: 121,
      fps: 16,
      num_inference_steps: 35,
      mode: null,
    },
  });

  const migrated = await loadConfig();
  assert.equal(migrated.imageModel, "black-forest-labs/flux.2-klein-4b");
  assert.equal(migrated.videoModel, "nvidia/cosmos3-nano");
  // Defaults that belonged to the retired models are dropped entirely.
  assert.deepEqual(migrated.imageDefaults, {});
  assert.deepEqual(migrated.videoDefaults, {});
});

test("defaults that violate the current model limits are dropped", async () => {
  await saveConfig({
    baseUrl: "https://ai.api.nvidia.com",
    apiKey: "nvapi-current",
    imageModel: "black-forest-labs/flux.2-klein-4b",
    videoModel: "nvidia/cosmos3-nano",
    imageDefaults: { width: 1024, height: 1024, steps: 30, cfg_scale: 7, mode: "text-to-image" },
    videoDefaults: { resolution: "720p", num_frames: 121, fps: 16, mode: null },
  });

  const loaded = await loadConfig();
  assert.deepEqual(loaded.imageDefaults, { width: 1024, height: 1024 });
  assert.deepEqual(loaded.videoDefaults, { num_frames: 121, fps: 16 });
});

test("maskKey hides the middle of the key", () => {
  assert.equal(maskKey(null), null);
  const masked = maskKey("nvapi-abcdefgh12345678");
  assert.ok(masked.startsWith("nvap"));
  assert.ok(masked.endsWith("5678"));
  assert.ok(!masked.includes("abcdefgh"));
});
