#!/usr/bin/env node
// Runs the test suite in a way that works on Node 18, 20, 22 and 24.
// `node --test <dir>` behaves differently across versions, so the files are
// resolved here and passed explicitly.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = path.join(ROOT, "test");

const files = fs
  .readdirSync(TEST_DIR)
  .filter((file) => file.endsWith(".test.js"))
  .sort()
  .map((file) => path.join(TEST_DIR, file));

if (!files.length) {
  console.error("No test files found in", TEST_DIR);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
