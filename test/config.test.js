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

  config.apiKey = "nvapi-1234567890";
  config.imageModel = "stabilityai/stable-diffusion-3-medium";
  const file = await saveConfig(config);
  assert.equal(file, configPath());

  const reloaded = await loadConfig();
  assert.equal(reloaded.apiKey, "nvapi-1234567890");
  assert.equal(reloaded.imageModel, "stabilityai/stable-diffusion-3-medium");
  assert.equal(reloaded.videoModel, "nvidia/cosmos-predict2.5");
});

test("maskKey hides the middle of the key", () => {
  assert.equal(maskKey(null), null);
  const masked = maskKey("nvapi-abcdefgh12345678");
  assert.ok(masked.startsWith("nvap"));
  assert.ok(masked.endsWith("5678"));
  assert.ok(!masked.includes("abcdefgh"));
});
