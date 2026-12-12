#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_IMAGE_MODEL,
  configPath,
  defaultOutputDir,
  loadConfig,
  maskKey,
  resolveApiKey,
  saveConfig,
} from "./config.js";
import { isCloudBaseUrl, resolveEndpoint } from "./nim.js";
import { startPerchanceServer } from "./perchance-server.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(HERE, "server.js");
const DEFAULT_NAME = "opennim";

function resolveExecutable(name) {
  if (process.platform !== "win32") return { file: name, kind: "direct" };
  const result = spawnSync("where.exe", [name], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0 || !result.stdout) return null;
  const candidates = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const exe = candidates.find((candidate) => /\.(exe|com)$/i.test(candidate));
  if (exe) return { file: exe, kind: "direct" };
  const script = candidates.find((candidate) => /\.(cmd|bat)$/i.test(candidate));
  if (script) return { file: script, kind: "cmd" };
  if (candidates[0]) return { file: candidates[0], kind: "direct" };
  return null;
}

/**
 * Resolves the node binary that is used to start the MCP server.
 *
 * process.execPath is the most reliable source: it is the interpreter that
 * runs this installer right now, so it always exists - even in GUI shells
 * that have no PATH at all (nvm, fnm and volta set PATH only in the
 * interactive profile). The PATH lookup is only the fallback.
 */
function resolveNodeBinary() {
  const execPath = process.execPath;
  if (execPath && fs.existsSync(execPath)) {
    const base = path.basename(execPath).toLowerCase();
    if (base === "node" || base === "node.exe") return execPath;
  }
  const resolved = resolveExecutable("node");
  if (resolved) return resolved.file;
  return execPath || "node";
}

function spawnExecutable(resolved, args, options = {}) {
  if (resolved.kind === "cmd") {
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", "call", resolved.file, ...args], {
      windowsHide: true,
      ...options,
    });
  }
  return spawnSync(resolved.file, args, { windowsHide: true, ...options });
}

function run(command, args) {
  const resolved = resolveExecutable(command);
  const printable = [resolved?.file ?? command, ...args].join(" ");
  if (!resolved) {
    return { ok: false, reason: `'${command}' was not found in PATH`, printed: printable };
  }
  const result = spawnExecutable(resolved, args, { stdio: "inherit" });
  if (result.error) return { ok: false, reason: result.error.message, printed: printable };
  return {
    ok: result.status === 0,
    reason: result.status === 0 ? null : `exit code ${result.status}`,
    printed: printable,
  };
}

function commandExists(command) {
  const resolved = resolveExecutable(command);
  if (!resolved) return false;
  const result = spawnExecutable(resolved, ["--version"], { stdio: "ignore" });
  if (result.error) return false;
  return result.status === 0;
}

/* ---------------------------------------------------------------- JSONC --- */

function stripJsonComments(text) {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (char === "\n") {
        inLine = false;
        out += char;
      }
      continue;
    }
    if (inBlock) {
      if (char === "*" && next === "/") {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      inLine = true;
      i += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlock = true;
      i += 1;
      continue;
    }
    out += char;
  }
  return out;
}

function removeTrailingCommas(text) {
  return text.replace(/,(\s*[}\]])/g, "$1");
}

function parseJsonc(text) {
  return JSON.parse(removeTrailingCommas(stripJsonComments(text)));
}

async function readJsonFile(file) {
  try {
    const raw = await fs.promises.readFile(file, "utf8");
    return { data: parseJsonc(raw), raw };
  } catch (error) {
    if (error && error.code === "ENOENT") return { data: null, raw: null };
    throw new Error(`Could not parse ${file}: ${error.message}`);
  }
}

async function writeJsonFile(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function findMatchingBrace(text, openIndex) {
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === "\\") {
        i += 1;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findKeyObject(text, key) {
  const match = new RegExp(`"${key}"\\s*:\\s*\\{`).exec(text);
  if (!match) return null;
  const open = text.indexOf("{", match.index);
  const close = findMatchingBrace(text, open);
  if (close < 0) return null;
  return { open, close, keyIndex: match.index };
}

function entryText(name, entry, indent = "      ") {
  const command = JSON.stringify(entry.command);
  return `${indent}"${name}": {\n${indent}  "type": "${entry.type}",\n${indent}  "command": ${command}\n${indent}}`;
}

/** Leading whitespace of the line that contains `index`. */
function indentAt(raw, index) {
  const lineStart = raw.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
  return /^[ \t]*/.exec(raw.slice(lineStart, index))[0];
}

/**
 * OpenCode reads MCP servers from two places:
 *
 *   current:  "mcp": { "servers": { "<name>": { ... } } }
 *   legacy:   "mcp": { "<name>": { ... } }
 *
 * The current OpenCode CLI (>= 2.x) writes the "servers" form. The flat form
 * is still accepted by older installs, so both are detected when reading and
 * the "servers" form is written.
 */
function findMcpSection(raw) {
  return findKeyObject(raw, "mcp");
}

function findServersSection(raw) {
  const mcp = findMcpSection(raw);
  if (!mcp) return null;
  const inner = raw.slice(mcp.open + 1, mcp.close);
  const match = /"servers"\s*:\s*\{/.exec(inner);
  if (!match) return null;
  const keyIndex = mcp.open + 1 + match.index;
  const open = mcp.open + 1 + match.index + match[0].length - 1;
  const close = findMatchingBrace(raw, open);
  if (close < 0) return null;
  return { open, close, keyIndex };
}

/**
 * Finds a server entry in the OpenCode config.
 * The "servers" section is searched first; the legacy flat form inside "mcp"
 * is only used when there is no "servers" section at all.
 *
 * Returns { keyStart, entryOpen, entryClose, inServers } or null.
 */
function findOpencodeEntry(raw, name) {
  const pattern = new RegExp(`"${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:\\s*\\{`);
  const servers = findServersSection(raw);
  const mcp = findMcpSection(raw);

  const locate = (scope) => {
    if (!scope) return null;
    const inner = raw.slice(scope.open + 1, scope.close);
    const match = pattern.exec(inner);
    if (!match) return null;
    const keyStart = scope.open + 1 + match.index;
    const braceOffset = inner.slice(match.index).indexOf("{");
    const entryOpen = keyStart + braceOffset;
    const entryClose = findMatchingBrace(raw, entryOpen);
    if (entryClose < 0) return null;
    return { keyStart, entryOpen, entryClose };
  };

  const inServers = locate(servers);
  if (inServers) return { ...inServers, inServers: true };

  const legacy = locate(mcp);
  if (legacy) return { ...legacy, inServers: false };

  return null;
}

/**
 * Removes a server entry including a surrounding comma, keeping the JSON
 * valid in both the "servers" and the legacy flat form.
 */
function removeEntryText(raw, entry) {
  let start = entry.keyStart;
  while (start > 0 && /\s/.test(raw[start - 1])) start -= 1;

  let end = entry.entryClose + 1;
  if (raw[end] === ",") {
    end += 1;
  } else {
    // The entry is the last one - remove the comma in front of it as well.
    let prev = start - 1;
    while (prev >= 0 && /\s/.test(raw[prev])) prev -= 1;
    if (raw[prev] === ",") start = prev;
  }
  return raw.slice(0, start) + raw.slice(end);
}

async function upsertOpencodeServer(file, name, entry) {
  let raw = null;
  try {
    raw = await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }

  if (raw === null) {
    const document = {
      $schema: "https://opencode.ai/config.json",
      mcp: { servers: { [name]: entry } },
    };
    await writeJsonFile(file, document);
    return { changed: true, file };
  }

  // Make sure the file is valid before touching it.
  parseJsonc(raw);

  const existing = findOpencodeEntry(raw, name);
  if (existing) {
    const current = raw.slice(existing.entryOpen, existing.entryClose + 1);
    const indent = indentAt(raw, existing.keyStart);
    const replacement = `{\n${indent}  "type": "${entry.type}",\n${indent}  "command": ${JSON.stringify(entry.command)}\n${indent}}`;

    if (existing.inServers) {
      if (current === replacement) return { changed: false, file };
      const updated = raw.slice(0, existing.entryOpen) + replacement + raw.slice(existing.entryClose + 1);
      await fs.promises.writeFile(file, updated, "utf8");
      return { changed: true, file };
    }

    // Legacy flat entry - move it into the "servers" section.
    const withoutEntry = removeEntryText(raw, existing);
    const servers = findServersSection(withoutEntry);
    if (servers) {
      const inner = withoutEntry.slice(servers.open + 1, servers.close);
      const isEmpty = inner.trim() === "";
      const entryIndent = `${indentAt(withoutEntry, servers.keyIndex)}  `;
      const block = `\n${entryText(name, entry, entryIndent)}${isEmpty ? "" : ","}`;
      const updated = withoutEntry.slice(0, servers.open + 1) + block + withoutEntry.slice(servers.open + 1);
      await fs.promises.writeFile(file, updated, "utf8");
      return { changed: true, file, migrated: true };
    }

    const mcp = findMcpSection(withoutEntry);
    if (mcp) {
      const mcpInner = withoutEntry.slice(mcp.open + 1, mcp.close);
      const isEmpty = mcpInner.trim() === "";
      const mcpIndent = indentAt(withoutEntry, mcp.keyIndex);
      const serversIndent = `${mcpIndent}  `;
      const block = `\n${serversIndent}"servers": {\n${entryText(name, entry, `${serversIndent}  `)}\n${serversIndent}}${isEmpty ? "" : ","}`;
      const updated = withoutEntry.slice(0, mcp.open + 1) + block + withoutEntry.slice(mcp.open + 1);
      await fs.promises.writeFile(file, updated, "utf8");
      return { changed: true, file, migrated: true };
    }

    const updated = withoutEntry.slice(0, existing.entryOpen) + replacement + withoutEntry.slice(existing.entryClose + 1);
    await fs.promises.writeFile(file, updated, "utf8");
    return { changed: true, file };
  }

  const servers = findServersSection(raw);
  if (servers) {
    const inner = raw.slice(servers.open + 1, servers.close);
    const isEmpty = inner.trim() === "";
    const entryIndent = `${indentAt(raw, servers.keyIndex)}  `;
    const block = `\n${entryText(name, entry, entryIndent)}${isEmpty ? "" : ","}`;
    const updated = raw.slice(0, servers.open + 1) + block + raw.slice(servers.open + 1);
    await fs.promises.writeFile(file, updated, "utf8");
    return { changed: true, file };
  }

  const mcp = findMcpSection(raw);
  if (mcp) {
    const mcpInner = raw.slice(mcp.open + 1, mcp.close);
    const isEmpty = mcpInner.trim() === "";
    const mcpIndent = indentAt(raw, mcp.keyIndex);
    const serversIndent = `${mcpIndent}  `;
    const block = `\n${serversIndent}"servers": {\n${entryText(name, entry, `${serversIndent}  `)}\n${serversIndent}}${isEmpty ? "" : ","}`;
    const updated = raw.slice(0, mcp.open + 1) + block + raw.slice(mcp.open + 1);
    await fs.promises.writeFile(file, updated, "utf8");
    return { changed: true, file };
  }

  const closeIndex = raw.lastIndexOf("}");
  const before = raw.slice(0, closeIndex).replace(/\s+$/, "");
  const needsComma = !before.endsWith("{") && !before.endsWith(",") && !before.endsWith("[");
  const block = `${needsComma ? "," : ""}\n  "mcp": {\n    "servers": {\n${entryText(name, entry, "      ")}\n    }\n  }\n`;
  const updated = before + block + raw.slice(closeIndex);
  await fs.promises.writeFile(file, updated, "utf8");
  return { changed: true, file };
}

async function removeOpencodeServer(file, name) {
  let raw = null;
  try {
    raw = await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
    return { changed: false, file, reason: "file not found" };
  }

  const entry = findOpencodeEntry(raw, name);
  if (!entry) return { changed: false, file, reason: "entry not found" };

  const updated = removeEntryText(raw, entry);
  await fs.promises.writeFile(file, updated, "utf8");
  return { changed: true, file };
}

/* -------------------------------------------------------------- clients --- */

function claudeProjectConfig(cwd) {
  return path.join(cwd, ".mcp.json");
}

function claudeUserConfig() {
  return path.join(os.homedir(), ".claude.json");
}

/**
 * Returns the OpenCode config file that should be used.
 * A .jsonc file is preferred because it is the format OpenCode documents and
 * because it keeps comments - but an existing .json is used as well.
 */
function opencodeConfigPath(dir) {
  const jsonc = path.join(dir, "opencode.jsonc");
  const json = path.join(dir, "opencode.json");
  if (fs.existsSync(jsonc)) return jsonc;
  if (fs.existsSync(json)) return json;
  return json;
}

function opencodeGlobalConfig() {
  const dir = process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(os.homedir(), ".config", "opencode");
  return opencodeConfigPath(dir);
}

function opencodeProjectConfig(cwd) {
  return opencodeConfigPath(cwd);
}

async function registerClaude({ name, scope, cwd }) {
  const cli = "claude";
  const node = resolveNodeBinary();
  if (commandExists("claude")) {
    const args = [
      "mcp",
      "add",
      "--scope",
      scope,
      "--transport",
      "stdio",
      name,
      "--",
      node,
      SERVER_PATH,
    ];
    let result = run(cli, args);
    if (!result.ok) {
      // A server with that name may already exist - replace it.
      run(cli, ["mcp", "remove", name, "--scope", scope]);
      result = run(cli, args);
    }
    if (result.ok) return { ok: true, how: "claude mcp add" };
    return { ok: false, reason: result.reason, command: result.printed };
  }

  // Fallback: write the MCP configuration directly.
  const file = scope === "project" ? claudeProjectConfig(cwd) : claudeUserConfig();
  const { data } = await readJsonFile(file);
  const config = data && typeof data === "object" ? data : {};
  config.mcpServers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  config.mcpServers[name] = {
    type: "stdio",
    command: node,
    args: [SERVER_PATH],
  };
  await writeJsonFile(file, config);
  return { ok: true, how: `config file ${file}`, note: "Restart Claude Code so it picks up the new server." };
}

async function registerOpencode({ name, scope, cwd }) {
  const node = resolveNodeBinary();
  if (commandExists("opencode")) {
    const args = ["mcp", "add", name];
    if (scope === "user") args.push("--global");
    args.push("--", node, SERVER_PATH);
    const result = run("opencode", args);
    if (result.ok) return { ok: true, how: "opencode mcp add" };
    return { ok: false, reason: result.reason, command: result.printed };
  }

  const file = scope === "user" ? opencodeGlobalConfig() : opencodeProjectConfig(cwd);
  const entry = { type: "local", command: [node, SERVER_PATH] };
  const result = await upsertOpencodeServer(file, name, entry);
  return {
    ok: true,
    how: result.changed ? `config file ${file}` : `already registered in ${file}`,
    note: "OpenCode reloads MCP servers automatically.",
  };
}

async function unregisterClaude({ name, scope, cwd }) {
  const cli = "claude";
  if (commandExists("claude")) {
    const args = ["mcp", "remove", name];
    if (scope !== "project") args.push("--scope", scope);
    const result = run(cli, args);
    if (result.ok) return { ok: true, how: "claude mcp remove" };
  }
  const file = scope === "project" ? claudeProjectConfig(cwd) : claudeUserConfig();
  const { data } = await readJsonFile(file);
  if (data?.mcpServers?.[name]) {
    delete data.mcpServers[name];
    await writeJsonFile(file, data);
    return { ok: true, how: `removed from ${file}` };
  }
  return { ok: false, reason: `not found in ${file}` };
}

async function unregisterOpencode({ name, scope, cwd }) {
  if (commandExists("opencode")) {
    const result = run("opencode", ["mcp", "remove", name]);
    if (result.ok) return { ok: true, how: "opencode mcp remove" };
  }
  const file = scope === "user" ? opencodeGlobalConfig() : opencodeProjectConfig(cwd);
  const result = await removeOpencodeServer(file, name);
  return {
    ok: result.changed,
    how: result.changed ? `removed from ${file}` : null,
    reason: result.changed ? null : result.reason,
  };
}

/* ------------------------------------------------------------- commands --- */

function parseArgs(argv) {
  const options = { client: "all", scope: "user", name: DEFAULT_NAME, cwd: process.cwd() };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--client" || arg === "-c") options.client = argv[++i];
    else if (arg === "--scope" || arg === "-s") options.scope = argv[++i];
    else if (arg === "--name" || arg === "-n") options.name = argv[++i];
    else if (arg === "--cwd") options.cwd = path.resolve(argv[++i]);
    else if (arg === "--api-key") options.apiKey = argv[++i];
    else if (arg === "--clear") options.clear = true;
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else positional.push(arg);
  }
  if (!["all", "claude", "opencode"].includes(options.client)) {
    throw new Error(`Unknown client "${options.client}". Use claude, opencode or all.`);
  }
  if (!["user", "project"].includes(options.scope)) {
    throw new Error(`Unknown scope "${options.scope}". Use user or project.`);
  }
  return { options, positional };
}

async function cmdInstall(options) {
  const targets = options.client === "all" ? ["claude", "opencode"] : [options.client];
  console.log(`Installing ${options.name} MCP server (${options.scope} scope)`);
  console.log(`  node:   ${resolveNodeBinary()}`);
  console.log(`  server: ${SERVER_PATH}`);
  for (const target of targets) {
    const register = target === "claude" ? registerClaude : registerOpencode;
    const result = await register({ name: options.name, scope: options.scope, cwd: options.cwd });
    if (result.ok) {
      console.log(
        `  [ok] ${target}: registered via ${result.how}${result.note ? ` (${result.note})` : ""}`,
      );
    } else {
      console.error(`  [fail] ${target}: ${result.reason || "unknown error"}`);
      if (result.command) console.error(`         command was: ${result.command}`);
      process.exitCode = 1;
    }
  }
  console.log("");
  console.log("Next step: tell your AI assistant:");
  console.log('  "Set the NVIDIA NIM API key to <your-key>"');
  console.log("The AI will call the configure_nvidia_nim tool and store the key locally.");
}

async function cmdUninstall(options) {
  const targets = options.client === "all" ? ["claude", "opencode"] : [options.client];
  for (const target of targets) {
    const unregister = target === "claude" ? unregisterClaude : unregisterOpencode;
    const result = await unregister({ name: options.name, scope: options.scope, cwd: options.cwd });
    console.log(`  [${result.ok ? "ok" : "skip"}] ${target}: ${result.how || result.reason}`);
  }
}

/**
 * Reads the registered entry of an MCP server from a client config.
 * OpenCode accepts two layouts, so both are checked.
 */
function opencodeEntry(data, name) {
  const current = data?.mcp?.servers?.[name];
  if (current) return { entry: current, layout: "mcp.servers" };
  const legacy = data?.mcp?.[name];
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    return { entry: legacy, layout: "mcp (legacy flat)" };
  }
  return { entry: null, layout: null };
}

async function readClientEntry(target, options) {
  const file =
    target === "claude"
      ? options.scope === "project"
        ? claudeProjectConfig(options.cwd)
        : claudeUserConfig()
      : options.scope === "user"
        ? opencodeGlobalConfig()
        : opencodeProjectConfig(options.cwd);
  const { data } = await readJsonFile(file).catch(() => ({ data: null }));

  if (target === "claude") {
    const entry = data?.mcpServers?.[options.name] || null;
    return {
      file,
      entry,
      layout: entry ? "mcpServers" : null,
      serverPath: entry?.args?.[0],
      command: entry?.command,
    };
  }

  const { entry, layout } = opencodeEntry(data, options.name);
  const commandArray = Array.isArray(entry?.command) ? entry.command : null;
  return {
    file,
    entry,
    layout,
    serverPath: commandArray?.[1],
    command: commandArray?.[0],
  };
}

// Makes sure the MCP server is registered and points to a file that exists.
// Claude Code and OpenCode start a stdio MCP server automatically the first
// time a tool of it is used - this command only repairs the registration.
async function cmdEnsure(options) {
  const targets = options.client === "all" ? ["claude", "opencode"] : [options.client];
  const node = resolveNodeBinary();
  let repaired = 0;

  for (const target of targets) {
    const current = await readClientEntry(target, options);
    const pathExists = current.serverPath ? fs.existsSync(current.serverPath) : false;
    const commandOk = current.command === node;

    if (current.entry && pathExists && commandOk) {
      console.log(`  [ok] ${target}: registered (${current.file})`);
      continue;
    }

    const register = target === "claude" ? registerClaude : registerOpencode;
    const result = await register({ name: options.name, scope: options.scope, cwd: options.cwd });
    if (result.ok) {
      repaired += 1;
      console.log(`  [fixed] ${target}: ${result.how}`);
    } else {
      console.error(`  [fail] ${target}: ${result.reason || "unknown error"}`);
      process.exitCode = 1;
    }
  }

  if (repaired === 0) {
    console.log("Everything is registered - the MCP server starts automatically when a tool is used.");
  } else {
    console.log("Registration repaired. The MCP server starts automatically when a tool is used.");
  }
}

async function cmdStatus(options) {
  const config = await loadConfig();
  const key = resolveApiKey(config);
  console.log("NVIDIA NIM media MCP");
  console.log(`  config file      : ${configPath()}`);
  console.log(
    `  api key          : ${
      key ? `${maskKey(key)} (${config.apiKey ? "config file" : "environment"})` : "not set"
    }`,
  );
  console.log(`  base url         : ${config.baseUrl}${isCloudBaseUrl(config.baseUrl) ? "" : " (self-hosted)"}`);
  console.log(`  image model      : ${config.imageModel}`);
  console.log(
    `  image endpoint   : POST ${
      resolveEndpoint(config.imageModel, { endpoint: config.imageEndpoint, baseUrl: config.baseUrl }).url
    }`,
  );
  console.log(`  output directory : ${defaultOutputDir(config)}`);

  const claudeFile =
    options.scope === "project" ? claudeProjectConfig(options.cwd) : claudeUserConfig();
  const claudeData = await readJsonFile(claudeFile).catch(() => ({ data: null }));
  console.log(
    `  claude code      : ${
      claudeData.data?.mcpServers?.[options.name] ? "registered" : "not registered"
    } (${claudeFile})`,
  );

  const opencodeFile =
    options.scope === "user" ? opencodeGlobalConfig() : opencodeProjectConfig(options.cwd);
  const opencodeData = await readJsonFile(opencodeFile).catch(() => ({ data: null }));
  const { entry, layout } = opencodeEntry(opencodeData.data, options.name);
  console.log(
    `  opencode         : ${
      entry ? `registered (${layout})` : "not registered"
    } (${opencodeFile})`,
  );
}

async function cmdConfigure(options) {
  const config = await loadConfig();
  if (options.clear) {
    config.apiKey = null;
    await saveConfig(config);
    console.log("API key removed.");
    return;
  }
  if (options.apiKey) {
    config.apiKey = String(options.apiKey).trim().replace(/^['"]|['"]$/g, "");
    await saveConfig(config);
    console.log(`API key stored (${maskKey(config.apiKey)}).`);
    return;
  }
  console.log(
    "Usage: opennim configure --api-key nvapi-...  (or --clear)",
  );
}

function printHelp() {
  console.log(
    `opennim - NVIDIA NIM image generation for Claude Code and OpenCode

Usage:
  opennim install [--client all|claude|opencode] [--scope user|project] [--name ${DEFAULT_NAME}]
  opennim ensure [--client all|claude|opencode] [--scope user|project]
  opennim uninstall [--client all|claude|opencode] [--scope user|project]
  opennim status
  opennim configure --api-key <nvapi-key> | --clear
  opennim serve [--port PORT] [--host HOST]

Environment variables:
  NVIDIA_API_KEY       used when no key is stored in the config file
  NIM_MEDIA_CONFIG_DIR use a custom config directory
  NIM_PERCHANCE_PORT   port for the Perchance-compatible HTTP API (default 3737)
  NIM_PERCHANCE_HOST   host for the Perchance-compatible HTTP API (default 127.0.0.1)

After installing, tell your AI assistant:
  "Set the NVIDIA NIM API key to nvapi-..."
It will call the configure_nvidia_nim tool, then use generate_image.

The MCP server runs over stdio: Claude Code and OpenCode start it automatically the first
time a tool of it is used. "opennim ensure" repairs the registration if it is missing.`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const first = argv[0] || "help";
  const command = first.startsWith("-") ? "help" : first;
  const { options } = parseArgs(command === "help" ? argv : argv.slice(1));

  switch (command) {
    case "install":
    case "setup":
    case "i":
      await cmdInstall(options);
      break;
    case "uninstall":
    case "remove":
      await cmdUninstall(options);
      break;
    case "status":
      await cmdStatus(options);
      break;
    case "ensure":
    case "doctor":
    case "fix":
      await cmdEnsure(options);
      break;
    case "configure":
    case "config":
      await cmdConfigure(options);
      break;
    case "serve":
    case "server":
      await startPerchanceServer();
      break;
    case "help":
    default:
      printHelp();
      if (command !== "help") process.exitCode = 1;
      break;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
