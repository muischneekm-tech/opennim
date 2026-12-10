import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");

test("the MCP server exposes the NIM tools over stdio", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    stderr: "ignore",
  });
  const client = new Client({ name: "nim-media-test", version: "1.0.0" }, { capabilities: {} });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    assert.deepEqual(
      names.sort(),
      ["configure_nvidia_nim", "generate_image", "generate_video", "list_nim_models", "nim_status"],
    );

    const image = tools.find((tool) => tool.name === "generate_image");
    assert.ok(image.inputSchema.properties.prompt, "generate_image needs a prompt argument");
    assert.ok(image.inputSchema.properties.model, "generate_image needs a model argument");

    const status = await client.callTool({ name: "nim_status", arguments: {} });
    assert.equal(status.isError, undefined);
    assert.match(status.content[0].text, /Base URL/);
  } finally {
    await client.close();
  }
});
