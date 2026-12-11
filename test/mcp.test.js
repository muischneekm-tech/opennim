import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");

async function withServer(run, options = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    stderr: "ignore",
    ...options,
  });
  const client = new Client({ name: "nim-media-test", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    await run(client);
  } finally {
    await client.close();
  }
}

test("the MCP server exposes the NIM tools over stdio", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-mcp-tools-"));
  await withServer(
    async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      assert.deepEqual(
        names.sort(),
        ["configure_nvidia_nim", "generate_image", "list_nim_models", "nim_status"],
      );

      const image = tools.find((tool) => tool.name === "generate_image");
      assert.ok(image.inputSchema.properties.prompt, "generate_image needs a prompt argument");
      assert.ok(image.inputSchema.properties.model, "generate_image needs a model argument");
      assert.ok(image.inputSchema.properties.output_path, "generate_image needs an output_path argument");
      assert.ok(image.inputSchema.properties.filename, "generate_image needs a filename argument");

      const status = await client.callTool({ name: "nim_status", arguments: {} });
      assert.equal(status.isError, undefined);
      assert.match(status.content[0].text, /Base URL/);
      assert.match(status.content[0].text, /Image endpoint: POST https:\/\/ai\.api\.nvidia\.com\/v1\/genai\//);
    },
    { env: { ...process.env, NIM_MEDIA_CONFIG_DIR: path.join(dir, "config") } },
  );
});

test("the MCP server never writes to stdout except JSON-RPC", async () => {
  const server = fs.readFileSync(SERVER_PATH, "utf8");
  const withoutComments = server.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  // console.log / console.info / console.debug would corrupt the stdio stream.
  assert.ok(
    !/console\.(log|info|debug)\s*\(/.test(withoutComments.replace(/console\.(log|info|debug)\s*=\s*\(/g, "")),
    "the MCP server must not call console.log/info/debug",
  );
});

test("generate_image reports a clear error when no API key is configured", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-mcp-nokey-"));
  await withServer(
    async (client) => {
      const result = await client.callTool({
        name: "generate_image",
        arguments: { prompt: "a cat" },
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /NVIDIA API key/i);
    },
    {
      env: { ...process.env, NVIDIA_API_KEY: "", NIM_API_KEY: "", NGC_API_KEY: "", NIM_MEDIA_CONFIG_DIR: path.join(dir, "config") },
    },
  );
});

test("list_nim_models documents the verified endpoints", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-mcp-models-"));
  await withServer(
    async (client) => {
      const result = await client.callTool({ name: "list_nim_models", arguments: {} });
      const text = result.content[0].text;
      assert.match(text, /black-forest-labs\/flux\.2-klein-4b/);
      assert.match(text, /\/v1\/genai\/black-forest-labs\/flux\.2-klein-4b/);
      // Retired models must not be advertised.
      assert.ok(!text.includes("flux.1-dev"));
      assert.ok(!text.includes("cosmos3-nano"));
    },
    { env: { ...process.env, NIM_MEDIA_CONFIG_DIR: path.join(dir, "config") } },
  );
});
