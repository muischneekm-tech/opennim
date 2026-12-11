# opennim

[![npm version](https://img.shields.io/npm/v/opennim.svg)](https://www.npmjs.com/package/opennim)
[![npm downloads](https://img.shields.io/npm/dm/opennim.svg)](https://www.npmjs.com/package/opennim)
[![CI](https://github.com/muischneekm-tech/opennim/actions/workflows/ci.yml/badge.svg)](https://github.com/muischneekm-tech/opennim/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![GitHub](https://img.shields.io/badge/github-muischneekm-tech%2Fopennim-181717?logo=github)](https://github.com/muischneekm-tech/opennim)

Global npm installer for an MCP server that lets **Claude Code** and **OpenCode** generate
**images and videos with NVIDIA NIM** (`https://ai.api.nvidia.com`) – including FLUX.2,
FLUX.3 and NVIDIA Cosmos models.

The AI can also **store your NVIDIA API key for you**: just tell the assistant
*"set the NVIDIA NIM API key to nvapi-…"* and it calls the `configure_nvidia_nim` tool.

**Source code & docs:** <https://github.com/muischneekm-tech/opennim>

---

## Quick start (npm installer)

```bash
# 1. install the package globally
npm install -g opennim

# 2. register the MCP server with Claude Code and OpenCode
opennim install --client all --scope user
```

The package also registers itself automatically during `npm install -g` – but **npm 11+ only runs
install scripts after they were approved**. If the postinstall did not run, use one of these:

```bash
# one command that also approves the install script (npm 11+)
npm install -g --allow-scripts=opennim opennim

# or approve once for your user account
npm config set allow-scripts=opennim --location=user
npm install -g opennim
```

No global install and no script permission needed – this runs the installer straight away:

```bash
npx -y opennim install --client all --scope user
```

Options:

| Option | Values | Default | Meaning |
| --- | --- | --- | --- |
| `--client` | `claude`, `opencode`, `all` | `all` | Which client(s) to register |
| `--scope` | `user`, `project` | `user` | `user` = every project, `project` = current folder only |
| `--name` | any name | `opennim` | MCP server name |

Other commands:

```bash
opennim status      # show key status and registration
opennim configure --api-key nvapi-...   # store the key from the shell
opennim configure --clear              # remove the stored key
opennim uninstall --client all --scope user
```

## Giving the AI the API key

After registration, type this in Claude Code or OpenCode:

> Set the NVIDIA NIM API key to `nvapi-xxxxxxxx`

The assistant calls `configure_nvidia_nim`, which writes the key to
`%APPDATA%\opennim\config.json` (Linux/macOS: `~/.config/opennim/config.json`)
with user-only permissions. The key is never returned to the model.

Alternative: set the `NVIDIA_API_KEY` environment variable – the server uses it automatically and
the config file is then optional.

## Auto start – you never start the server yourself

`opennim` is a **stdio** MCP server. Claude Code and OpenCode spawn it automatically the first
time one of its tools is used and shut it down again when the session ends. There is no daemon,
no port and no manual start.

So the flow is simply:

> you: *"generate an image of a cat wearing sunglasses"*
> AI: calls `generate_image` → the client starts the server → the picture comes back inline

If the registration is ever missing (fresh machine, moved folder, new client version), repair it
in one command:

```bash
opennim ensure            # checks Claude Code + OpenCode and re-registers what is missing
opennim ensure --client claude
opennim status            # read-only overview
```

`opennim ensure` also verifies that the registered server file still exists and points it to the
right place if not. The AI can run this command itself if the generation tools are missing.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `configure_nvidia_nim` | store the API key + defaults (base URL, models, output folder) |
| `nim_status` | show whether a key is configured and which models are used |
| `list_nim_models` | list known image/video model ids with their endpoints |
| `generate_image` | text → image, returns the image inline and saves it to disk |
| `generate_video` | text or image → video, saves an `.mp4` and returns its absolute path |

Both generation tools accept `output_dir`, `filename` and `output_path` to control where the
file is written. `generate_image` also accepts `image_path` for image editing, and
`generate_video` accepts `image_path` as the starting frame for image-to-video.

Generated files are written to `<project>/nim-media/` by default (or the folder you configure).

Long running video jobs send MCP **progress notifications**, so clients do not abort the call
while the NVIDIA job is still polling.

## Models

Image models (default `black-forest-labs/flux.2-klein-4b`):

- `black-forest-labs/flux.2-klein-4b` – `POST /v1/genai/black-forest-labs/flux.2-klein-4b`
  (width/height 768–1344 step 64, steps 1–4, cfg_scale 1, samples 1)
- `black-forest-labs/flux-3-image-klein` – `POST /v1/genai/black-forest-labs/flux-3-image-klein`
  (width/height 512–1568 step 16, steps 1–50, cfg_scale 1–20, samples 1)

Video models (default `nvidia/cosmos3-nano`):

- `nvidia/cosmos3-nano` – `POST /v1/cosmos/nvidia/cosmos3-nano`, body uses `model_mode`
  (`text2video`, `image2video` or `text2image`). Responses contain `b64_video` or `b64_image`.
  `generate_image` uses the `text2image` mode automatically.

Retired models are rejected by NVIDIA and are no longer listed: `black-forest-labs/flux.1-dev`
and `flux.1-schnell` (HTTP 410 since 2026-12-06) as well as
`stabilityai/stable-diffusion-3-medium`. Config files that still reference them are migrated
automatically to the current defaults.

Any other model id from your NVIDIA account works too – pass it as `model` or store it with
`configure_nvidia_nim`. Preview models must be enabled for your account on
[build.nvidia.com](https://build.nvidia.com); otherwise the endpoint answers `404 page not found`.
If a value is outside the model limits it is clamped (for example `cfg_scale: 7` becomes `1` for
FLUX.2), and unsupported fields are dropped instead of failing the request.

## Self-hosted NIM

`base_url` can point at a NIM container instead of the cloud API:

```json
{
  "baseUrl": "http://localhost:8000",
  "videoModel": "nvidia/cosmos3-nano"
}
```

Any host that is not `api.nvidia.com` is treated as a self-hosted deployment. Requests then go to
`POST /v1/infer`, the `model` field is added to the body automatically, and no API key is required.
If the container is reachable only through a proxy or serves another path, set
`image_endpoint` / `video_endpoint` to `/v1/infer`, another path, or a full URL.
`nim_status` shows the resolved URL for both models.

You can also keep the cloud API for images and route only video to a local container:

```json
{
  "baseUrl": "https://ai.api.nvidia.com",
  "videoEndpoint": "http://localhost:8000/v1/infer"
}
```

## Troubleshooting

### Cosmos3 returns `404 page not found`

On the hosted API this means the preview route is not provisioned for your account – it is not a
payload, key, or code problem. NVIDIA enables Cosmos3-Nano per account. Open
[build.nvidia.com/nvidia/cosmos3-nano](https://build.nvidia.com/nvidia/cosmos3-nano), sign in,
click **Deploy** / **Get API key** and accept the preview terms. If the route remains unavailable,
run the Cosmos3 NIM container yourself and point `base_url` or `video_endpoint` at
`http://localhost:8000/v1/infer`.

`opennim` distinguishes the cases when it reports an error:

- `404 page not found` on a cloud Cosmos route → preview access is missing
  (the error hint includes the self-hosted alternative);
- `404` on a self-hosted `/v1/infer` → container/model name or endpoint path is wrong;
- connection errors (`ECONNREFUSED`, timeouts) → the container is not running or the URL/port is
  wrong; the error includes the URL that was tried.

### Other preview models

A `403` means the key is valid but the model is not enabled for the account. A `401` means the key
itself was rejected.

## Manual configuration

Claude Code (`.mcp.json` in your project):

```json
{
  "mcpServers": {
    "opennim": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/opennim/src/server.js"]
    }
  }
}
```

OpenCode (`~/.config/opencode/opencode.json` or `opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "opennim": {
        "type": "local",
        "command": ["node", "/absolute/path/to/opennim/src/server.js"]
      }
    }
  }
}
```

OpenCode v2 stores servers under `mcp.servers`; the installer also reads and migrates the
legacy flat `mcp.<name>` form automatically.

## Development

```bash
npm install
npm test
node src/cli.js install --client all --scope user
```

## Notes

- The API key is stored in plain text in your user profile; on Linux/macOS the file is chmod `600`.
  Use the `NVIDIA_API_KEY` environment variable if you prefer not to store it.
- Video generation can take minutes. The server waits for the NIM job and polls it if the API
  answers asynchronously. Progress notifications keep the client from timing out.
- NVIDIA's safety filter may answer with HTTP 200 and `finishReason: CONTENT_FILTERED`. The file
  is then NVIDIA's placeholder image, not a generated result – the tool returns it together with
  a warning so the prompt can be rephrased.
- `extra_body` lets you pass model specific fields that are not exposed as dedicated arguments.
  Fields the selected model does not support are dropped and reported in the tool output.

## License

MIT
