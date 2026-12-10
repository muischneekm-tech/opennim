# opennim

[![npm version](https://img.shields.io/npm/v/opennim.svg)](https://www.npmjs.com/package/opennim)
[![npm downloads](https://img.shields.io/npm/dm/opennim.svg)](https://www.npmjs.com/package/opennim)
[![CI](https://github.com/muischneekm-tech/opennim/actions/workflows/ci.yml/badge.svg)](https://github.com/muischneekm-tech/opennim/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![GitHub](https://img.shields.io/badge/github-muischneekm-tech%2Fopennim-181717?logo=github)](https://github.com/muischneekm-tech/opennim)

Global npm installer for an MCP server that lets **Claude Code** and **OpenCode** generate
**images and videos with NVIDIA NIM** (`https://ai.api.nvidia.com`) – including FLUX,
Stable Diffusion and NVIDIA Cosmos models.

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
| `list_nim_models` | list known image/video model ids |
| `generate_image` | text → image, returns the image inline and saves it to disk |
| `generate_video` | text → video, saves an `.mp4` and returns its absolute path |

Generated files are written to `<project>/nim-media/` by default (or the folder you configure).

## Models

Image models (default `black-forest-labs/flux.1-dev`):

- `black-forest-labs/flux.1-dev`
- `stabilityai/stable-diffusion-3-medium`

Video models (default `nvidia/cosmos-predict2.5`):

- `nvidia/cosmos-predict2.5`
- `nvidia/cosmos-predict1-7b-text2world`

Any other model id from your NVIDIA account works too – pass it as `model` or store it with
`configure_nvidia_nim`.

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

OpenCode (`~/.config/opencode/opencode.json`):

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
  answers asynchronously.
- `extra_body` lets you pass model specific fields (for example `image`, `negative_prompt`,
  `strength`) that are not exposed as dedicated arguments.

## License

MIT
