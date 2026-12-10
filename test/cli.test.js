import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "src", "cli.js");

test("the installer writes a valid opencode.json with the mcp server entry", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(
    configFile,
    `{\n  "$schema": "https://opencode.ai/config.json",\n  "mcp": {\n    "other": { "type": "local", "command": ["node", "x.js"] }\n  }\n}\n`,
    "utf8",
  );

  const result = spawnSync(
    process.execPath,
    [CLI, "install", "--client", "opencode", "--scope", "project", "--cwd", dir],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const written = fs.readFileSync(configFile, "utf8");
  const parsed = JSON.parse(written);
  assert.ok(parsed.mcp.servers["opennim"], "server entry is missing");
  assert.equal(parsed.mcp.servers["opennim"].type, "local");
  assert.ok(parsed.mcp.servers["opennim"].command.length === 2);
  assert.ok(parsed.mcp.other, "existing entries are kept");
});

test("the installer can remove its entry again and keeps the file valid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nim-cli-rm-"));
  const configFile = path.join(dir, "opencode.json");
  fs.writeFileSync(configFile, `{\n  "mcp": {\n    "servers": {}\n  }\n}\n`, "utf8");

  const install = spawnSync(
    process.execPath,
    [CLI, "install", "--client", "opencode", "--scope", "project", "--cwd", dir],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(install.status, 0, install.stderr || install.stdout);

  const remove = spawnSync(
    process.execPath,
    [CLI, "uninstall", "--client", "opencode", "--scope", "project", "--cwd", dir],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(remove.status, 0, remove.stderr || remove.stdout);

  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(parsed.mcp.servers.opennim, undefined);
  assert.ok(parsed.mcp.servers, "the servers section is kept");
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
