#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_VIDEO_MODEL,
  configPath,
  defaultOutputDir,
  loadConfig,
  maskKey,
  resolveApiKey,
  saveConfig,
} from "./config.js";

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

  const servers = findKeyObject(raw, "servers");
  const mcp = findKeyObject(raw, "mcp");

  if (servers) {
    const inner = raw.slice(servers.open + 1, servers.close);
    const existing = new RegExp(`"${name}"\\s*:\\s*\\{`).exec(inner);
    if (existing) {
      const keyStart = servers.open + 1 + existing.index;
      const braceOffset = inner.slice(existing.index).indexOf("{");
      const entryOpen = keyStart + braceOffset;
      const entryClose = findMatchingBrace(raw, entryOpen);
      const current = raw.slice(entryOpen, entryClose + 1);
      const replacement = `{\n        "type": "${entry.type}",\n        "command": ${JSON.stringify(entry.command)}\n      }`;
      if (current === replacement) return { changed: false, file };
      const updated = raw.slice(0, entryOpen) + replacement + raw.slice(entryClose + 1);
      await fs.promises.writeFile(file, updated, "utf8");
      return { changed: true, file };
    }
    const isEmpty = inner.trim() === "";
    const block = `\n    ${entryText(name, entry, "    ")}${isEmpty ? "" : ","}`;
    const updated = raw.slice(0, servers.open + 1) + block + raw.slice(servers.open + 1);
    await fs.promises.writeFile(file, updated, "utf8");
    return { changed: true, file };
  }

  if (mcp) {
    const mcpInner = raw.slice(mcp.open + 1, mcp.close);
    const isEmpty = mcpInner.trim() === "";
    const block = `\n    "servers": {\n      ${entryText(name, entry, "      ")}\n    }${isEmpty ? "" : ","}`;
    const updated = raw.slice(0, mcp.open + 1) + block + raw.slice(mcp.open + 1);
    await fs.promises.writeFile(file, updated, "utf8");
    return { changed: true, file };
  }

  const closeIndex = raw.lastIndexOf("}");
  const before = raw.slice(0, closeIndex).replace(/\s+$/, "");
  const needsComma = !before.endsWith("{") && !before.endsWith(",") && !before.endsWith("[");
  const block = `${needsComma ? "," : ""}\n  "mcp": {\n    "servers": {\n      ${entryText(name, entry, "      ")}\n    }\n  }\n`;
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

  const servers = findKeyObject(raw, "servers");
  if (!servers) return { changed: false, file, reason: "no mcp.servers section" };

  const inner = raw.slice(servers.open + 1, servers.close);
  const existing = new RegExp(`"${name}"\\s*:\\s*\\{`).exec(inner);
  if (!existing) return { changed: false, file, reason: "entry not found" };

  const keyStart = servers.open + 1 + existing.index;
  const braceOffset = inner.slice(existing.index).indexOf("{");
  const entryOpen = keyStart + braceOffset;
  const entryClose = findMatchingBrace(raw, entryOpen);

  let start = keyStart;
  while (start > 0 && /\s/.test(raw[start - 1])) start -= 1;
  let end = entryClose + 1;
  if (raw[end] === ",") {
    end += 1;
  } else {
    // The entry was the last one - remove the comma in front of it as well.
    let prev = start - 1;
    while (prev >= 0 && /\s/.test(raw[prev])) prev -= 1;
    if (raw[prev] === ",") start = prev;
  }
  const updated = raw.slice(0, start) + raw.slice(end);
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

function opencodeGlobalConfig() {
  const dir = process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(os.homedir(), ".config", "opencode");
  const jsonc = path.join(dir, "opencode.jsonc");
  return fs.existsSync(jsonc) ? jsonc : path.join(dir, "opencode.json");
}

function opencodeProjectConfig(cwd) {
  const jsonc = path.join(cwd, "opencode.jsonc");
  return fs.existsSync(jsonc) ? jsonc : path.join(cwd, "opencode.json");
}

async function registerClaude({ name, scope, cwd }) {
  const cli = "claude";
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
      process.execPath,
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
    command: process.execPath,
    args: [SERVER_PATH],
  };
  await writeJsonFile(file, config);
  return { ok: true, how: `config file ${file}`, note: "Restart Claude Code so it picks up the new server." };
}

async function registerOpencode({ name, scope, cwd }) {
  if (commandExists("opencode")) {
    const args = ["mcp", "add", name];
    if (scope === "user") args.push("--global");
    args.push("--", process.execPath, SERVER_PATH);
    const result = run("opencode", args);
    if (result.ok) return { ok: true, how: "opencode mcp add" };
    return { ok: false, reason: result.reason, command: result.printed };
  }

  const file = scope === "user" ? opencodeGlobalConfig() : opencodeProjectConfig(cwd);
  const entry = { type: "local", command: [process.execPath, SERVER_PATH] };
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
  console.log(`  node:   ${process.execPath}`);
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
  const entry =
    target === "claude" ? data?.mcpServers?.[options.name] : data?.mcp?.servers?.[options.name];
  const serverPath = target === "claude" ? entry?.args?.[0] : entry?.command?.[1];
  const command = target === "claude" ? entry?.command : entry?.command?.[0];
  return { file, entry, serverPath, command };
}

// Makes sure the MCP server is registered and points to a file that exists.
// Claude Code and OpenCode start a stdio MCP server automatically the first
// time a tool of it is used - this command only repairs the registration.
async function cmdEnsure(options) {
  const targets = options.client === "all" ? ["claude", "opencode"] : [options.client];
  let repaired = 0;

  for (const target of targets) {
    const current = await readClientEntry(target, options);
    const pathExists = current.serverPath ? fs.existsSync(current.serverPath) : false;
    const commandOk = current.command === process.execPath;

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

async function cmdStatus(options) {  const config = await loadConfig();
  const key = resolveApiKey(config);
  console.log("NVIDIA NIM media MCP");
  console.log(`  config file      : ${configPath()}`);
  console.log(
    `  api key          : ${
      key ? `${maskKey(key)} (${config.apiKey ? "config file" : "environment"})` : "not set"
    }`,
  );
  console.log(`  base url         : ${config.baseUrl}`);
  console.log(`  image model      : ${config.imageModel}`);
  console.log(`  video model      : ${config.videoModel}`);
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
  console.log(
    `  opencode         : ${
      opencodeData.data?.mcp?.servers?.[options.name] ? "registered" : "not registered"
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
    `opennim - NVIDIA NIM image/video generation for Claude Code and OpenCode

Usage:
  opennim install [--client all|claude|opencode] [--scope user|project] [--name ${DEFAULT_NAME}]
  opennim ensure [--client all|claude|opencode] [--scope user|project]
  opennim uninstall [--client all|claude|opencode] [--scope user|project]
  opennim status
  opennim configure --api-key <nvapi-key> | --clear

Environment variables:
  NVIDIA_API_KEY       used when no key is stored in the config file
  NIM_MEDIA_CONFIG_DIR use a custom config directory

After installing, tell your AI assistant:
  "Set the NVIDIA NIM API key to nvapi-..."
It will call the configure_nvidia_nim tool, then use generate_image / generate_video.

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
