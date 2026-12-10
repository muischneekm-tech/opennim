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
import { NimClient, NimError, resolveOutputPath, suggestFileName } from "./nim.js";

const SERVER_NAME = "opennim";
const SERVER_VERSION = "1.0.0";

const MODEL_PRESETS = [
  {
    model: "black-forest-labs/flux.1-dev",
    kind: "image",
    note: "FLUX.1-dev text-to-image, good prompt adherence and typography.",
  },
  {
    model: "stabilityai/stable-diffusion-3-medium",
    kind: "image",
    note: "Stable Diffusion 3 Medium, reliable general purpose image model.",
  },
  {
    model: "nvidia/cosmos-predict2.5",
    kind: "video",
    note: "NVIDIA Cosmos Predict 2.5, text/image to video generation.",
  },
  {
    model: "nvidia/cosmos-predict1-7b-text2world",
    kind: "video",
    note: "NVIDIA Cosmos Predict 1 7B text-to-world video generation.",
  },
];

function log(message) {
  console.error(`[${SERVER_NAME}] ${message}`);
}

async function clientFor(config) {
  const apiKey = resolveApiKey(config);
  if (!apiKey) {
    throw new Error(
      "No NVIDIA API key configured. Use the configure_nvidia_nim tool with the API key the user gave you, or set the NVIDIA_API_KEY environment variable.",
    );
  }
  return new NimClient({ baseUrl: config.baseUrl, apiKey });
}

async function saveMedia(outputDir, kind, media, outputName) {
  await fs.promises.mkdir(outputDir, { recursive: true });
  const saved = [];
  for (const [index, item] of media.entries()) {
    const fileName = outputName
      ? outputName.endsWith(".") || !outputName.includes(".")
            ? `${outputName}${item.mediaType.startsWith("video/") ? ".mp4" : ".png"}`
            : outputName
          : suggestFileName(kind, item.mediaType, index);
    const target = resolveOutputPath(outputDir, fileName);
    await fs.promises.writeFile(target, item.data);
    saved.push({ path: target, mediaType: item.mediaType, bytes: item.data.length });
  }
  return saved;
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
        output_dir: z.string().optional().describe("Folder where generated media is saved."),
        image_defaults: z
          .object({
            mode: z.string().optional(),
            width: z.number().int().min(64).max(4096).optional(),
            height: z.number().int().min(64).max(4096).optional(),
            cfg_scale: z.number().min(0).max(30).optional(),
            steps: z.number().int().min(1).max(150).optional(),
            n: z.number().int().min(1).max(4).optional(),
          })
          .optional(),
        video_defaults: z
          .object({
            mode: z.string().nullable().optional(),
            num_frames: z.number().int().min(1).max(1000).optional(),
            fps: z.number().int().min(1).max(120).optional(),
            resolution: z.string().optional(),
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
      const text = [
        `Configured: ${key ? "yes" : "no"} (source: ${source})`,
        `API key: ${maskKey(key) || "not set"}`,
        `Base URL: ${config.baseUrl}`,
        `Image model: ${config.imageModel}`,
        `Video model: ${config.videoModel}`,
        `Output directory: ${defaultOutputDir(config)}`,
      ].join("\n");
      return { content: [{ type: "text", text }] };
    },
  );

  server.registerTool(
    "list_nim_models",
    {
      title: "List NVIDIA NIM models",
      description: "List known NVIDIA NIM image and video model identifiers that can be used as the 'model' argument.",
      inputSchema: {},
    },
    async () => {
      const config = await loadConfig();
      const lines = MODEL_PRESETS.map(
        (preset) => `- ${preset.model} (${preset.kind}): ${preset.note}`,
      ).join("\n");
      const text = [
        "Known NVIDIA NIM models:",
        lines,
        "",
        `Currently configured image model: ${config.imageModel}`,
        `Currently configured video model: ${config.videoModel}`,
        "Any other model id available in your NVIDIA build.nvidia.com account can be passed to generate_image/generate_video.",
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
        negative_prompt: z.string().optional().describe("What should not appear in the image."),
        model: z.string().optional().describe("NIM model id, e.g. black-forest-labs/flux.1-dev"),
        width: z.number().int().min(64).max(4096).optional(),
        height: z.number().int().min(64).max(4096).optional(),
        count: z.number().int().min(1).max(4).optional().describe("How many images to generate."),
        steps: z.number().int().min(1).max(150).optional(),
        cfg_scale: z.number().min(0).max(30).optional(),
        seed: z.number().int().optional(),
        output_dir: z.string().optional().describe("Folder for the generated files."),
        output_name: z.string().optional().describe("File name (without extension) for the generated file."),
        extra_body: z.record(z.string(), z.any()).optional().describe("Extra JSON fields sent to NIM."),
      },
    },
    async (args) => {
      try {
        const config = await loadConfig();
        const client = await clientFor(config);
        const model = args.model || config.imageModel;
        const outputDir = args.output_dir ? path.resolve(args.output_dir) : defaultOutputDir(config);

        const { media, json } = await client.generateImage(
          { ...args, model },
          config.imageDefaults,
          { endpoint: config.imageEndpoint || undefined },
        );

        if (!media.length) {
          throw new Error(`NVIDIA NIM returned no image data. Response: ${JSON.stringify(json).slice(0, 1000)}`);
        }

        const saved = await saveMedia(outputDir, "image", media, args.output_name);
        const summary = saved.map((file) => `Saved ${file.path} (${file.mediaType}, ${file.bytes} bytes)`).join("\n");
        const content = [
          {
            type: "text",
            text: `Generated ${saved.length} image(s) with ${model}.\n${summary}`,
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
            content: [{ type: "text", text: `NVIDIA NIM error: ${error.message}\n${error.details || ""}` }],
            isError: true,
          };
        }
        throw error;
      }
    },
  );

  server.registerTool(
    "generate_video",
    {
      title: "Generate video",
      description:
        "Generate a video with NVIDIA NIM from a text prompt. Call this whenever the user asks for a video. The video is saved to disk and the absolute path is returned.",
      inputSchema: {
        prompt: z.string().min(1).describe("Text description of the video."),
        model: z.string().optional().describe("NIM video model id, e.g. nvidia/cosmos-predict2.5"),
        mode: z.string().optional().describe("Some models require a mode, e.g. text-to-video."),
        num_frames: z.number().int().min(1).max(1000).optional(),
        fps: z.number().int().min(1).max(120).optional(),
        resolution: z.string().optional().describe("For example 720p."),
        width: z.number().int().min(64).max(4096).optional(),
        height: z.number().int().min(64).max(4096).optional(),
        seed: z.number().int().optional(),
        output_dir: z.string().optional().describe("Folder for the generated file."),
        output_name: z.string().optional().describe("File name (without extension) for the generated file."),
        extra_body: z.record(z.string(), z.any()).optional().describe("Extra JSON fields sent to NIM."),
      },
    },
    async (args) => {
      try {
        const config = await loadConfig();
        const client = await clientFor(config);
        const model = args.model || config.videoModel;
        const outputDir = args.output_dir ? path.resolve(args.output_dir) : defaultOutputDir(config);

        const { media, json } = await client.generateVideo(
          { ...args, model },
          config.videoDefaults,
          { endpoint: config.videoEndpoint || undefined },
        );

        if (!media.length) {
          throw new Error(`NVIDIA NIM returned no video data. Response: ${JSON.stringify(json).slice(0, 1000)}`);
        }

        const saved = await saveMedia(outputDir, "video", media, args.output_name);
        const summary = saved.map((file) => `Saved ${file.path} (${file.mediaType}, ${file.bytes} bytes)`).join("\n");
        return {
          content: [
            {
              type: "text",
              text: `Generated ${saved.length} video(s) with ${model}.\n${summary}`,
            },
          ],
        };
      } catch (error) {
        if (error instanceof NimError) {
          return {
            content: [{ type: "text", text: `NVIDIA NIM error: ${error.message}\n${error.details || ""}` }],
            isError: true,
          };
        }
        throw error;
      }
    },
  );

  return server;
}

export async function main() {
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
