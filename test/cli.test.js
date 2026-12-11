import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "src", "cli.js");

function install(dir, extra = []) {
  return spawnSync(
    process.execPath,
    [CLI, "install", "--client", "opencode", "--scope", "project", "--cwd", dir, ...extra],
    { encoding: "utf8", windowsHide: true },
  );
}

function uninstall(dir, extra = []) {
  return spawnSync(
    process.execPath,
    [CLI, "uninstall", "--client", "opencode", "--scope", "project", "--cwd", dir, ...extra],
    { encoding: "utf8", windowsHide: true },
  );
}

test("the installer writes the mcp.servers entry and keeps existing ones", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(
    configFile,
    `{\n  "$schema": "https://opencode.ai/config.json",\n  "mcp": {\n    "servers": {\n      "other": { "type": "local", "command": ["node", "x.js"] }\n    }\n  }\n}\n`,
    "utf8",
  );

  const result = install(dir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.ok(parsed.mcp.servers.opennim, "server entry is missing");
  assert.equal(parsed.mcp.servers.opennim.type, "local");
  assert.ok(parsed.mcp.servers.opennim.command.length === 2);
  assert.ok(parsed.mcp.servers.other, "existing entries are kept");
});

test("the installer upgrades a legacy flat mcp entry to the mcp.servers layout", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-flat-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(
    configFile,
    `{\n  "mcp": {\n    "opennim": { "type": "local", "command": ["node", "old.js"] },\n    "rea": { "type": "local", "command": ["npx", "rea"] }\n  }\n}\n`,
    "utf8",
  );

  const result = install(dir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.ok(parsed.mcp.servers?.opennim, "the entry was not written to mcp.servers");
  assert.equal(parsed.mcp.servers.opennim.command[1], path.join(HERE, "..", "src", "server.js"));
  assert.ok(parsed.mcp.rea, "unrelated flat entries are kept");
});

test("the installer prefers an existing opencode.jsonc and keeps its comments", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-jsonc-"));
  const jsoncFile = path.join(dir, "opencode.jsonc");
  fs.writeFileSync(
    jsoncFile,
    `{\n  // my OpenCode settings\n  "$schema": "https://opencode.ai/config.json",\n  "mcp": {\n    "servers": {\n      // keep me\n      "other": { "type": "local", "command": ["node", "x.js"] }\n    }\n  }\n}\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "opencode.json"), `{}\n`, "utf8");

  const result = install(dir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const raw = fs.readFileSync(jsoncFile, "utf8");
  assert.match(raw, /\/\/ my OpenCode settings/, "comments were destroyed");
  assert.match(raw, /\/\/ keep me/, "comments were destroyed");
  assert.ok(raw.includes('"opennim"'), "the entry was not written to the jsonc file");

  const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""));
  assert.ok(parsed.mcp.servers.opennim);
  assert.ok(parsed.mcp.servers.other);
});

test("the installer handles jsonc with trailing commas", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-trailing-"));
  const jsoncFile = path.join(dir, "opencode.jsonc");
  fs.writeFileSync(
    jsoncFile,
    `{\n  /* block comment */\n  "mcp": {\n    "servers": {\n    },\n  },\n}\n`,
    "utf8",
  );

  const result = install(dir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const raw = fs.readFileSync(jsoncFile, "utf8");
  assert.match(raw, /\/\* block comment \*\//, "comments were destroyed");
  assert.ok(raw.includes('"opennim"'));
});

test("the installer can remove its entry again and keeps the file valid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-rm-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(configFile, `{\n  "mcp": {\n    "servers": {}\n  }\n}\n`, "utf8");

  assert.equal(install(dir).status, 0);
  assert.equal(uninstall(dir).status, 0);

  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(parsed.mcp.servers.opennim, undefined);
  assert.ok(parsed.mcp.servers, "the servers section is kept");
});

test("the installer removes a legacy flat entry as well", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-rm-flat-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(
    configFile,
    `{\n  "mcp": {\n    "opennim": { "type": "local", "command": ["node", "x.js"] },\n    "rea": { "type": "local", "command": ["npx", "rea"] }\n  }\n}\n`,
    "utf8",
  );

  assert.equal(uninstall(dir).status, 0);

  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(parsed.mcp.opennim, undefined);
  assert.ok(parsed.mcp.rea, "unrelated entries are removed as well");
});

test("ensure repairs a missing registration and is idempotent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-ensure-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(configFile, `{\n  "mcp": {\n    "servers": {}\n  }\n}\n`, "utf8");

  const ensure = spawnSync(
    process.execPath,
    [CLI, "ensure", "--client", "opencode", "--scope", "project", "--cwd", dir],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(ensure.status, 0, ensure.stderr || ensure.stdout);

  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.ok(parsed.mcp.servers.opennim, "ensure did not register the server");

  const second = spawnSync(
    process.execPath,
    [CLI, "ensure", "--client", "opencode", "--scope", "project", "--cwd", dir],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(second.status, 0);
  assert.match(second.stdout, /\[ok\] opencode: registered/);
});

test("the registered command is an absolute node path, not a bare 'node'", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-node-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(configFile, `{\n  "mcp": {\n    "servers": {}\n  }\n}\n`, "utf8");

  assert.equal(install(dir).status, 0);

  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  const command = parsed.mcp.servers.opennim.command[0];
  assert.ok(path.isAbsolute(command), `the node path is not absolute: ${command}`);
  assert.ok(fs.existsSync(command), `the node path does not exist: ${command}`);
});

test("status reports the configuration without leaking the key", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-status-"));
  const result = spawnSync(process.execPath, [CLI, "status", "--cwd", dir], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, NIM_MEDIA_CONFIG_DIR: path.join(dir, "config") },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /NVIDIA NIM media MCP/);
  assert.match(result.stdout, /api key\s+:\s+not set/);
});
