#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "src", "cli.js");

// Opt-out switch for users who do not want the installer to touch their configs.
if (process.env.NIM_MEDIA_SKIP_POSTINSTALL === "1") {
  process.exit(0);
}

const isGlobalInstall =
  process.env.npm_config_global === "true" ||
  process.env.npm_config_global === true ||
  String(process.env.npm_config_location || "").toLowerCase() === "global" ||
  process.env.NIM_MEDIA_AUTO_INSTALL === "1";

function banner(lines) {
  console.log("");
  for (const line of lines) console.log(line);
  console.log("");
}

if (!isGlobalInstall) {
  banner([
    "opennim installed (local).",
    "To register it with Claude Code and OpenCode run:",
    "  opennim install --client all --scope user",
  ]);
  process.exit(0);
}

banner([
  "opennim installed globally.",
  "Registering the MCP server with Claude Code and OpenCode ...",
]);

const result = spawnSync(process.execPath, [CLI, "install", "--client", "all", "--scope", "user"], {
  stdio: "inherit",
});

banner([
  result.status === 0
    ? "Done. Claude Code and OpenCode now have the 'opennim' MCP server."
    : "Registration was not fully successful - run 'opennim install --client all --scope user' to retry.",
  "",
  "Next step: tell your AI assistant:",
  '  "Set the NVIDIA NIM API key to nvapi-..."',
  "",
  "Commands:",
  "  opennim status",
  "  opennim install --client all --scope user",
  "  opennim uninstall --client all --scope user",
]);

process.exit(0);
