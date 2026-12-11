#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_VIDEO_MODEL,
  defaultOutputDir,
  loadConfig,
  maskKey,
  resolveApiKey,
  saveConfig,
} from "./config.js";
import {
  NimClient,
  NimError,
  isCloudBaseUrl,
  listModels,
  modelInfo,
  resolveEndpoint,
  resolveOutputPath,
  suggestFileName,
} from "./nim.js";

const SERVER_NAME = "opennim";
const SERVER_VERSION = "1.2.0";

function log(message) {
  // stderr only - stdout carries the JSON-RPC stream.
  console.error(`[${SERVER_NAME}] ${message}`);
}

/**
 * Sends MCP progress notifications while a long running tool call is in
 * flight. Without them clients abort the request after their timeout
 * (often 60 seconds), which is far too short for a video generation.
 */
function progressReporter(extra) {
  const token = extra?._meta?.progressToken;
  if (token === undefined || token === null) return null;
  const send = extra?.sendNotification;
  if (typeof send !== "function") return null;

  let step = 0;
  return async ({ progress, total, message }) => {
    step += 1;
    try {
      await send({
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress: typeof progress === "number" ? progress : step,
          ...(total !== undefined ? { total } : {}),
          ...(message ? { message } : {}),
        },
      });
    } catch {
      // A failed progress notification must never abort the generation.
    }
  };
}

async function clientFor(config, onProgress) {
  const apiKey = resolveApiKey(config);
  if (!apiKey && isCloudBaseUrl(config.baseUrl)) {
    throw new Error(
      "No NVIDIA API key configured. Use the configure_nvidia_nim tool with the API key the user gave you, or set the NVIDIA_API_KEY environment variable. A self-hosted NIM (base_url not on api.nvidia.com) does not need a key.",
    );
  }
  return new NimClient({ baseUrl: config.baseUrl, apiKey: apiKey || undefined, onProgress });
}

/**
 * Resolves where a file should be written.
 * - output_dir:  the folder
 * - filename:    the file name (extension is added when missing)
 * - output_path: a full path (file or folder)
 */
async function saveMedia(outputDir, kind, media, { outputName, outputPath } = {}) {
  await fs.promises.mkdir(outputDir, { recursive: true });
  const saved = [];

  for (const [index, item] of media.entries()) {
    const extension = item.mediaType.startsWith("video/") ? ".mp4" : ".png";
    let target;

    if (outputPath) {
      const resolved = path.resolve(outputPath);
      const looksLikeFile = path.extname(resolved) !== "";
      if (looksLikeFile) {
        target = resolved;
      } else {
        const base = outputName ? ensureExtension(outputName, extension) : suggestFileName(kind, item.mediaType, index);
        target = path.join(resolved, base);
      }
    } else {
      const fileName = outputName
        ? ensureExtension(outputName, extension)
        : suggestFileName(kind, item.mediaType, index);
      target = resolveOutputPath(outputDir, fileName);
    }

    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, item.data);
    saved.push({ path: target, mediaType: item.mediaType, bytes: item.data.length });
  }
  return saved;
}

function ensureExtension(name, extension) {
  if (!name) return name;
  if (path.extname(name)) return name;
  return `${name}${extension}`;
}

function errorText(error) {
  const lines = [error.message];
  if (error.details) lines.push(`Details: ${error.details}`);
  if (error.hint) lines.push(`Hint: ${error.hint}`);
  if (!error.hint && error.status === 404 && /not found for account/i.test(error.details || "")) {
    lines.push(
      "Hint: enable the model for your account on build.nvidia.com and create an API key there.",
    );
  }
  return lines.join("\n");
}

export function createServer() {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Generate images and videos with NVIDIA NIM (ai.api.nvidia.com). " +
        "When the user asks for an image or a video, call generate_image or generate_video right away - " +
        "do not ask for confirmation and do not look for other tools. " +
        "If the user provides an NVIDIA API key, call configure_nvidia_nim once to store it locally. " +
        "Generated files are written to disk and their absolute path is returned. " +
        "If these tools are missing in the session, run 'opennim ensure' in the shell to repair the " +
        "MCP registration - the server itself is started automatically by the client.",
    },
  );

  server.registerTool(
    "configure_nvidia_nim",
    {
      title: "Configure NVIDIA NIM",
      description:
        "Store the NVIDIA API key and optional defaults for this machine. Call this when the user gives you an NVIDIA API key (nvapi-...). The key is written to a local config file and is never echoed back.",
      inputSchema: {
        api_key: z
          .string()
          .optional()
          .describe("NVIDIA API key, usually starting with nvapi-. Leave empty to keep the current key."),
        clear_api_key: z.boolean().optional().describe("Remove the stored API key."),
        base_url: z.string().url().optional().describe("NIM base URL, default https://ai.api.nvidia.com"),
        image_model: z.string().optional().describe(`Default image model, default ${DEFAULT_IMAGE_MODEL}`),
        video_model: z.string().optional().describe(`Default video model, default ${DEFAULT_VIDEO_MODEL}`),
        image_endpoint: z
          .string()
          .optional()
          .describe(
            "Override the image endpoint path, e.g. /v1/genai/my-model. A full URL is allowed; /v1/infer targets a self-hosted NIM.",
          ),
        video_endpoint: z
          .string()
          .optional()
          .describe(
            "Override the video endpoint path, e.g. /v1/cosmos/my-model. A full URL is allowed; use /v1/infer for a self-hosted Cosmos NIM.",
          ),
        output_dir: z.string().optional().describe("Folder where generated media is saved."),
        image_defaults: z
          .object({
            width: z.number().int().min(64).max(4096).optional(),
            height: z.number().int().min(64).max(4096).optional(),
            cfg_scale: z.number().min(1).max(20).optional(),
            steps: z.number().int().min(1).max(150).optional(),
            samples: z.number().int().min(1).max(4).optional(),
          })
          .optional(),
        video_defaults: z
          .object({
            resolution: z.string().optional(),
            num_frames: z.number().int().min(25).max(397).optional(),
            fps: z.number().int().min(1).max(60).optional(),
            num_inference_steps: z.number().int().min(1).max(100).optional(),
            guidance_scale: z.number().min(1).max(7).optional(),
          })
          .optional(),
      },
    },
    async (args) => {
      const config = await loadConfig();
      let changed = [];

      if (args.clear_api_key) {
        config.apiKey = null;
        changed.push("api_key removed");
      }
      if (typeof args.api_key === "string" && args.api_key.trim()) {
        const cleaned = args.api_key.trim().replace(/^['"]|['"]$/g, "");
        if (!cleaned) throw new Error("The API key was empty.");
        config.apiKey = cleaned;
        changed.push("api_key stored");
      }
      if (args.base_url) {
        config.baseUrl = args.base_url.replace(/\/+$/, "");
        changed.push(`base_url=${config.baseUrl}`);
      }
      if (args.image_model) {
        config.imageModel = args.image_model;
        changed.push(`image_model=${config.imageModel}`);
      }
      if (args.video_model) {
        config.videoModel = args.video_model;
        changed.push(`video_model=${config.videoModel}`);
      }
      if (args.image_endpoint !== undefined) {
        config.imageEndpoint = args.image_endpoint || null;
        changed.push(`image_endpoint=${config.imageEndpoint || "default"}`);
      }
      if (args.video_endpoint !== undefined) {
        config.videoEndpoint = args.video_endpoint || null;
        changed.push(`video_endpoint=${config.videoEndpoint || "default"}`);
      }
      if (args.output_dir) {
        config.outputDir = path.resolve(args.output_dir);
        changed.push(`output_dir=${config.outputDir}`);
      }
      if (args.image_defaults) {
        config.imageDefaults = { ...config.imageDefaults, ...args.image_defaults };
        changed.push("image defaults updated");
      }
      if (args.video_defaults) {
        config.videoDefaults = { ...config.videoDefaults, ...args.video_defaults };
        changed.push("video defaults updated");
      }

      const file = await saveConfig(config);
      const lines = [
        changed.length ? `Updated: ${changed.join(", ")}` : "Nothing changed.",
        `Config file: ${file}`,
        `API key: ${maskKey(config.apiKey) || "not set"}`,
      ];
      if (config.apiKey && !config.apiKey.startsWith("nvapi-")) {
        lines.push("Note: the key does not start with 'nvapi-' - double check that it is a valid NVIDIA API key.");
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.registerTool(
    "nim_status",
    {
      title: "NVIDIA NIM status",
      description: "Show whether the NVIDIA NIM API key is configured, which models and defaults are used.",
      inputSchema: {},
    },
    async () => {
      const config = await loadConfig();
      const key = resolveApiKey(config);
      const source = config.apiKey ? "config file" : process.env.NVIDIA_API_KEY ? "NVIDIA_API_KEY env" : "not set";
      const imageEndpoint = resolveEndpoint(config.imageModel, {
        endpoint: config.imageEndpoint,
        baseUrl: config.baseUrl,
      });
      const videoEndpoint = resolveEndpoint(config.videoModel, {
        endpoint: config.videoEndpoint,
        baseUrl: config.baseUrl,
      });
      const text = [
        `Configured: ${key ? "yes" : "no"} (source: ${source})`,
        `API key: ${maskKey(key) || "not set"}`,
        `Base URL: ${config.baseUrl}`,
        `Image model: ${config.imageModel}`,
        `Image endpoint: POST ${imageEndpoint.url}`,
        `Video model: ${config.videoModel}`,
        `Video endpoint: POST ${videoEndpoint.url}`,
        `Output directory: ${defaultOutputDir(config)}`,
      ].join("\n");
      return { content: [{ type: "text", text }] };
    },
  );

  server.registerTool(
    "list_nim_models",
    {
      title: "List NVIDIA NIM models",
      description:
        "List the NVIDIA NIM image and video model identifiers that can be used as the 'model' argument, together with their endpoint and purpose.",
      inputSchema: {},
    },
    async () => {
      const config = await loadConfig();
      const lines = listModels()
        .map((entry) => `- ${entry.id} (${entry.kind}): ${entry.note}\n    endpoint: POST ${entry.endpoint}`)
        .join("\n");
      const notes = [];
      const imageInfo = modelInfo(config.imageModel);
      const videoInfo = modelInfo(config.videoModel);
      if (!imageInfo) {
        notes.push(
          `Note: the configured image model "${config.imageModel}" is not in the known list. It must be enabled for your NVIDIA account on build.nvidia.com.`,
        );
      }
      if (!videoInfo) {
        notes.push(
          `Note: the configured video model "${config.videoModel}" is not in the known list. It must be enabled for your NVIDIA account on build.nvidia.com.`,
        );
      }
      const text = [
        "Known NVIDIA NIM models:",
        lines,
        "",
        `Currently configured image model: ${config.imageModel}`,
        `Currently configured video model: ${config.videoModel}`,
        "Any other model id available in your NVIDIA build.nvidia.com account can be passed to generate_image/generate_video.",
        ...notes,
      ].join("\n");
      return { content: [{ type: "text", text }] };
    },
  );

  server.registerTool(
    "generate_image",
    {
      title: "Generate image",
      description:
        "Generate one or more images with NVIDIA NIM from a text prompt. Call this whenever the user asks for an image. Returns the image inline and saves it to disk.",
      inputSchema: {
        prompt: z.string().min(1).describe("Text description of the image."),
        negative_prompt: z.string().optional().describe("What should not appear in the image (not supported by every model)."),
        model: z.string().optional().describe(`NIM model id, e.g. ${DEFAULT_IMAGE_MODEL}`),
        width: z.number().int().min(64).max(4096).optional(),
        height: z.number().int().min(64).max(4096).optional(),
        count: z.number().int().min(1).max(4).optional().describe("How many images to generate."),
        steps: z.number().int().min(1).max(150).optional(),
        cfg_scale: z.number().min(1).max(20).optional(),
        seed: z.number().int().optional(),
        image_path: z.string().optional().describe("Local image file used as a reference for image editing."),
        output_dir: z.string().optional().describe("Folder for the generated files."),
        filename: z.string().optional().describe("File name for the generated file (extension is added when missing)."),
        output_path: z.string().optional().describe("Full path for the generated file or folder."),
        extra_body: z.record(z.string(), z.any()).optional().describe("Extra JSON fields sent to NIM."),
      },
    },
    async (args, extra) => {
      try {
        const config = await loadConfig();
        const onProgress = progressReporter(extra);
        const client = await clientFor(config, onProgress);
        const model = args.model || config.imageModel;
        const outputDir = args.output_dir ? path.resolve(args.output_dir) : defaultOutputDir(config);

        const { media, json, dropped, clamped, warning } = await client.generateImage(
          { ...args, model },
          config.imageDefaults,
          { endpoint: config.imageEndpoint || undefined, onProgress },
        );

        if (!media.length) {
          throw new Error(`NVIDIA NIM returned no image data. Response: ${JSON.stringify(json).slice(0, 1000)}`);
        }

        const saved = await saveMedia(outputDir, "image", media, {
          outputName: args.filename,
          outputPath: args.output_path,
        });
        const summary = saved.map((file) => `Saved ${file.path} (${file.mediaType}, ${file.bytes} bytes)`).join("\n");
        const notes = [];
        if (warning) {
          notes.push(`Warning: ${warning}`);
        }
        if (dropped?.length) {
          notes.push(`Ignored unsupported options for this model: ${dropped.join(", ")}`);
        }
        if (clamped?.length) {
          notes.push(`Adjusted to the model limits: ${clamped.join(", ")}`);
        }
        const content = [
          {
            type: "text",
            text: [`Generated ${saved.length} image(s) with ${model}.`, summary, ...notes].join("\n"),
          },
        ];
        for (const item of media) {
          content.push({
            type: "image",
            data: item.data.toString("base64"),
            mimeType: item.mediaType,
          });
        }
        return { content };
      } catch (error) {
        if (error instanceof NimError) {
          return {
            content: [{ type: "text", text: `NVIDIA NIM error: ${errorText(error)}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "generate_video",
    {
      title: "Generate video",
      description:
        "Generate a video with NVIDIA NIM from a text prompt. Call this whenever the user asks for a video. Pass image_path for image-to-video. The video is saved to disk and the absolute path is returned.",
      inputSchema: {
        prompt: z.string().min(1).describe("Text description of the video."),
        model: z.string().optional().describe(`NIM video model id, e.g. ${DEFAULT_VIDEO_MODEL}`),
        image_path: z
          .string()
          .optional()
          .describe("Local image file used as the starting frame (image-to-video)."),
        resolution: z.string().optional().describe("For example 720, 720_16_9 or 480_1_1."),
        num_frames: z.number().int().min(25).max(397).optional(),
        fps: z.number().int().min(1).max(60).optional(),
        num_inference_steps: z.number().int().min(1).max(100).optional(),
        guidance_scale: z.number().min(1).max(7).optional(),
        negative_prompt: z.string().optional(),
        seed: z.number().int().optional(),
        output_dir: z.string().optional().describe("Folder for the generated file."),
        filename: z.string().optional().describe("File name for the generated file (extension is added when missing)."),
        output_path: z.string().optional().describe("Full path for the generated file or folder."),
        extra_body: z.record(z.string(), z.any()).optional().describe("Extra JSON fields sent to NIM."),
      },
    },
    async (args, extra) => {
      try {
        const config = await loadConfig();
        const onProgress = progressReporter(extra);
        const client = await clientFor(config, onProgress);
        const model = args.model || config.videoModel;
        const outputDir = args.output_dir ? path.resolve(args.output_dir) : defaultOutputDir(config);

        const { media, json, dropped, clamped, warning } = await client.generateVideo(
          { ...args, model },
          config.videoDefaults,
          { endpoint: config.videoEndpoint || undefined, onProgress },
        );

        if (!media.length) {
          throw new Error(`NVIDIA NIM returned no video data. Response: ${JSON.stringify(json).slice(0, 1000)}`);
        }

        const saved = await saveMedia(outputDir, "video", media, {
          outputName: args.filename,
          outputPath: args.output_path,
        });
        const summary = saved.map((file) => `Saved ${file.path} (${file.mediaType}, ${file.bytes} bytes)`).join("\n");
        const notes = [];
        if (warning) {
          notes.push(`Warning: ${warning}`);
        }
        if (dropped?.length) {
          notes.push(`Ignored unsupported options for this model: ${dropped.join(", ")}`);
        }
        if (clamped?.length) {
          notes.push(`Adjusted to the model limits: ${clamped.join(", ")}`);
        }
        return {
          content: [
            {
              type: "text",
              text: [`Generated ${saved.length} video(s) with ${model}.`, summary, ...notes].join("\n"),
            },
          ],
        };
      } catch (error) {
        if (error instanceof NimError) {
          return {
            content: [{ type: "text", text: `NVIDIA NIM error: ${errorText(error)}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}

export async function main() {
  // Safety net: stdout carries the JSON-RPC stream, so nothing may ever be
  // written to it. Any console.log in a dependency is redirected to stderr.
  console.log = (...args) => console.error(...args);
  console.info = (...args) => console.error(...args);
  console.debug = (...args) => console.error(...args);

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("ready (stdio)");
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    log(`fatal: ${error.stack || error.message}`);
    process.exit(1);
  });
}
