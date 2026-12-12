#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_IMAGE_MODEL,
  loadConfig,
  resolveApiKey,
  defaultOutputDir,
} from "./config.js";
import { NimClient, modelInfo, resolveEndpoint } from "./nim.js";

const PORT = process.env.NIM_PERCHANCE_PORT || 3737;
const HOST = process.env.NIM_PERCHANCE_HOST || "127.0.0.1";

/**
 * Minimal HTTP server that mimics a web image-generation API so Perchance
 * (or any frontend) can be pointed at it. Under the hood it uses the same
 * NimClient that the MCP server uses, so all generation goes through
 * NVIDIA NIM - Perchance just sees a regular web endpoint.
 */
export async function startPerchanceServer() {
  const config = await loadConfig();
  const apiKey = resolveApiKey(config);
  const baseUrl = config.baseUrl;
  const model = config.imageModel || DEFAULT_IMAGE_MODEL;

  const client = new NimClient({ baseUrl, apiKey });

  const server = http.createServer(async (req, res) => {
    // CORS so Perchance (or any browser frontend) can call this from another origin.
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${HOST}`);

    /* ---------------------------------------------------------- health --- */
    if (url.pathname === "/health" || url.pathname === "/") {
      res.writeHead(200, { ...headers, "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          service: "nim-mcp perchance api",
          model,
          baseUrl,
        }),
      );
      return;
    }

    /* ------------------------------------------------------- generate --- */
    if (url.pathname === "/generate" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;

      let params;
      try {
        params = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { ...headers, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid JSON body" }));
        return;
      }

      const prompt = params.prompt || params.text || "";
      if (!prompt) {
        res.writeHead(400, { ...headers, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "prompt is required" }));
        return;
      }

      try {
        const { media, warning } = await client.generateImage(
          {
            prompt,
            model: params.model || model,
            width: params.width,
            height: params.height,
            steps: params.steps,
            cfg_scale: params.cfg_scale,
            samples: params.samples || 1,
            image_path: params.image_path,
            extra_body: params.extra_body,
          },
          {},
          {
            endpoint: config.imageEndpoint,
          },
        );

        if (!media.length) {
          res.writeHead(502, { ...headers, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "no image data returned" }));
          return;
        }

        const item = media[0];
        const base64 = item.data.toString("base64");
        const dataUrl = `data:${item.mediaType};base64,${base64}`;

        // Perchance-friendly JSON response with the image embedded as base64.
        res.writeHead(200, {
          ...headers,
          "Content-Type": "application/json",
        });
        res.end(
          JSON.stringify({
            ok: true,
            image: dataUrl,
            mediaType: item.mediaType,
            bytes: item.data.length,
            warning,
          }),
        );
        return;
      } catch (error) {
        res.writeHead(502, { ...headers, "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: error.message || String(error),
            hint: error.hint || null,
          }),
        );
        return;
      }
    }

    /* ---------------------------------------------------------- 404 --- */
    res.writeHead(404, { ...headers, "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  server.listen(PORT, HOST, () => {
    console.log(
      `[nim-mcp] Perchance-compatible image API listening on http://${HOST}:${PORT}`,
    );
    console.log(`  model : ${model}`);
    console.log(`  base  : ${baseUrl}`);
    console.log(`  POST http://${HOST}:${PORT}/generate  { "prompt": "..." }`);
    console.log(`  GET  http://${HOST}:${PORT}/health`);
  });

  return server;
}

export { PORT, HOST };