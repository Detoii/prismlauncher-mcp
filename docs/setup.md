# Setup: connecting MCP clients to prismlauncher-mcp

prismlauncher-mcp is a standard **stdio MCP server** supporting **Linux, macOS, and Windows** with **Prism Launcher** and **Freesm Launcher**. Build once:

```sh
cd prismlauncher-mcp
npm install
npm run build
```

Drop `--data-dir` to let auto-detection pick your default launcher data directory, or pass it explicitly to pin a specific directory (for example `~/.local/share/FreesmLauncher`, `~/.local/share/PrismLauncher`, `~/Library/Application Support/PrismLauncher`, or `%APPDATA%\PrismLauncher`).

## Linux / macOS example (Freesm Launcher AppImage)

Add to your MCP client config (e.g. `.mcp.json`, `~/.claude.json`, `~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "prismlauncher": {
      "command": "node",
      "args": [
        "/path/to/prismlauncher-mcp/dist/index.js",
        "--data-dir",
        "/home/you/.local/share/FreesmLauncher"
      ],
      "env": {
        "PRISM_EXE": "/home/you/AppImages/freesm_launcher.appimage"
      }
    }
  }
}
```

## Windows example (Prism Launcher)

```json
{
  "mcpServers": {
    "prismlauncher": {
      "command": "node",
      "args": [
        "C:\\path\\to\\prismlauncher-mcp\\dist\\index.js",
        "--data-dir",
        "C:\\Users\\you\\AppData\\Roaming\\PrismLauncher"
      ]
    }
  }
}
```

## Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.prismlauncher]
command = "node"
args = ["/path/to/prismlauncher-mcp/dist/index.js", "--data-dir", "/home/you/.local/share/FreesmLauncher"]
```

## Environment variables

| Variable | Meaning |
| --- | --- |
| `PRISM_DATA_DIR` | Launcher data dir (same as `--data-dir`) |
| `PRISM_EXE` | Path to launcher executable (`prismlauncher`, `freesmlauncher`, `.AppImage`, `.app` binary, or `.exe`) |
| `PRISM_MCP_READ_ONLY` | `1` = disable mutation tools (same as `--read-only`) |
| `PRISM_BRIDGE` | `0` = disable optional live bridge discovery |

## One data dir per server process

Each prismlauncher-mcp process is bound to one data dir. To work with both a test dir and your real launcher data, register two entries with different names (e.g. `prism-test`, `prism`) and keep the real one `--read-only` until you trust the workflow.

## CurseForge API key

CurseForge tools (`*_cf`) use your own CurseForge Core API key from the launcher's global config (`FlameKeyOverride` in `freesmlauncher.cfg` or `prismlauncher.cfg`), configured in **Launcher Settings → APIs**. Modrinth tools require no API key.
