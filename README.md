# prismlauncher-mcp

English | [日本語](README.ja.md)

An MCP (Model Context Protocol) server that lets an AI agent operate
[Prism Launcher](https://prismlauncher.org/) and compatible forks such as
[Freesm Launcher](https://freesmlauncher.org/) on **Linux, macOS, and Windows**
at the **file level** — create instances, install mods from Modrinth and
CurseForge, launch/stop the game, read logs and fetch screenshots — without
modifying the stock launcher. It also carries mod-translation support tools
(lang extraction, consistency checks and language-pack building) that run only
when explicitly called.

Everything here works with an unmodified Prism Launcher or Freesm Launcher
installation. When an optional `prism-bridge`-enabled build is running for the
data directory, supported live operations automatically route through it.

## Cross-platform & Freesm Launcher support

This fork extends upstream `prismlauncher-mcp` beyond Windows + stock Prism Launcher so **all 56 tools** work cleanly on **Linux, macOS, and Windows** with unmodified **Prism Launcher** or **Freesm Launcher** installations (no custom launcher build required):

- **Automatic launcher & config discovery:** Auto-detects `FreesmLauncher` and `PrismLauncher` data directories (Linux XDG and Flatpak, macOS `Application Support`, Windows `%APPDATA%`) and reads/writes whichever global config is present (`freesmlauncher.cfg` or `prismlauncher.cfg`, including `FlameKeyOverride` for CurseForge).
- **Automatic executable detection:** Finds `freesmlauncher` / `prismlauncher` on `PATH`, Linux `.AppImage` builds (under `~/AppImages`, `~/Applications`, `~/.local/bin`), macOS `.app` bundles (`/Applications` and `~/Applications`), and Windows installs (`%LOCALAPPDATA%\Programs` and `%ProgramFiles%`), or honors `PRISM_EXE`.
- **Native process detection & stopping:** Uses `/proc` inspection on Linux, `ps` (`ucomm` + space-safe paths) on macOS, and path-boundary matching on Windows for `get_instance_status`, `stop_instance`, and `set_setting`'s restart check.
- **No-bridge Java probing & diagnostics:** `list_javas` and `diagnose_instance` scan local JVM installations (`/usr/lib/jvm`, `<dataDir>/java`, `JAVA_HOME`, `sdkman`/`mise`/`asdf`, macOS JVMs, Windows JDKs with `javaw.exe` → `java.exe` probing) and resolve effective global vs. per-instance overrides without requiring `prism-bridge`.
- **No-bridge `.mrpack` export:** `export_instance` (`format: "mrpack"`) works at the file level without a bridge, building `modrinth.index.json` (with `sha1`/`sha512`) from Modrinth-indexed mods and packing remaining configs/overrides cleanly.
- **GUI & legacy compatibility:** Supports both `minecraft/` and `.minecraft/` game roots, legacy unsectioned MultiMC `instance.cfg` files, and Prism/Freesm GUI-written single-quoted `.index/*.pw.toml` files (in addition to double-quoted TOML).
- **Hardened modpack & safety workflows:** Zip Slip and path-traversal guards across imports/exports/worlds/langs, strict `--read-only` enforcement, collision-free rapid backups, concurrent `.mrpack` downloads, manifest-pinned CurseForge pack imports without duplicate unpinned deps, log-rotation recovery in `wait_for_event`, and disabled-state preservation + downgrade protection across Modrinth and CurseForge mod updates.

## How it works

Prism and Freesm Launcher keep almost everything an agent needs in plain files:

| Concern | File |
| --- | --- |
| Global settings | `freesmlauncher.cfg` or `prismlauncher.cfg` (INI) |
| Instance definition | `instances/<id>/instance.cfg` (INI) + `mmc-pack.json` |
| Component versions | [meta.prismlauncher.org](https://meta.prismlauncher.org/v1/) API |
| Mods | `instances/<id>/{minecraft,.minecraft}/mods/*.jar` + `.index/<slug>.pw.toml` (packwiz format) |
| Logs | `instances/<id>/{minecraft,.minecraft}/logs/latest.log` |
| Screenshots | `instances/<id>/{minecraft,.minecraft}/screenshots/*.png` |

Launching still goes through the launcher itself (`prismlauncher` / `freesmlauncher --launch <id>`), so
accounts, Java resolution and downloads stay in the launcher's hands. Both
`minecraft/` and `.minecraft/` instance game folders are supported.

## Translation support (explicit invocation only)

Three tools support translating mod language files. They are never triggered
automatically by other tools; a client must call them directly.

1. `extract_lang` — pull `assets/<modid>/lang/*` out of a mod jar into
   `prismlauncher-mcp/lang-work/<slug>/source/`.
2. Translate into `lang-work/<slug>/translated/` (same relative paths,
   target-locale file names), then `check_lang_consistency` — reports missing
   and extra keys, placeholder / format-code mismatches and untranslated
   leftovers against the source locale.
3. `build_lang_pack` — zip `translated/` into a resource pack and install it
   into an instance's `resourcepacks/` (overwriting an existing pack needs
   `confirm: true` and is backed up first).

## Safety model

- **Destructive tools require `confirm: true`** (`delete_instance`, `stop_instance`, `remove_mod`, `dedupe_mod`, `remove_server`, and overwriting an existing pack in `build_lang_pack`).
- Files that would be overwritten or deleted are first copied to
  `prismlauncher-mcp/backups/<timestamp>/` inside the data dir (with unique
  suffixes if multiple mutations occur within the same millisecond).
- **Every mutation is audit-logged** to `prismlauncher-mcp/agent-ops.jsonl` in the data dir.
- `--read-only` (or `PRISM_MCP_READ_ONLY=1`) disables all mutation tools and disk side effects (including startup migration and `crossrefs.json` writes).
- Path-traversal and Zip Slip guards keep every file operation contained inside the single data dir the server was started with.

## Quick start

```sh
npm install
npm run build
# Linux / macOS (example: Freesm Launcher)
node dist/index.js --data-dir ~/.local/share/FreesmLauncher
# Windows (example: Prism Launcher)
node dist/index.js --data-dir C:\path\to\PrismLauncher-data
```

Data dir resolution order:

1. `--data-dir` argument, or the `PRISM_DATA_DIR` environment variable
2. `UserData/` next to the executable (portable installs), if initialized
3. Platform default (`~/.local/share/{PrismLauncher,FreesmLauncher}` + Flatpak on Linux, `~/Library/Application Support/{PrismLauncher,FreesmLauncher}` on macOS, `%APPDATA%\{PrismLauncher,FreesmLauncher}` on Windows)

Set `PRISM_EXE` to point at your launcher executable (e.g. `prismlauncher`, `freesmlauncher`, an `.AppImage`, `.app` binary, or `prismlauncher.exe`) if it is not in a standard install location or on `PATH`.

## Tools

**Instances:** `list_instances`, `get_instance`, `create_instance`,
`clone_instance`, `delete_instance`, `set_instance_setting`,
`get_instance_setting`, `list_instance_settings` (the common keys with
their effective values in one call), `list_groups`,
`list_versions`, `export_instance` (.mrpack or plain zip; works both with and without the bridge),
`diagnose_instance` (launch-readiness: effective Java vs. the version the
instance's Minecraft requires, memory, concrete issues), `list_javas` (probes local JVMs and launcher-managed Javas without needing the bridge)

**Settings:** `get_settings`, `set_setting` (global `freesmlauncher.cfg` / `prismlauncher.cfg`)

**Mods (Modrinth):** `search_mods`, `install_mod` (mods, resource packs,
shaders, and datapacks; required dependencies are installed recursively and
reported; optional ones are only reported), `list_mods`, `remove_mod`,
`set_mod_enabled`, `check_mod_updates`, `update_mod` (preserves `.disabled`
state and never downgrades newer prereleases), `update_all_mods` (every mod
with a newer matching release, Modrinth and CurseForge; prerelease-only updates
are never applied silently), `list_mod_versions` (browse versions; pass a
version id to `install_mod` to pin or roll back). Required dependencies are
installed recursively with deduplication: an identical file already present is
not downloaded again, conflicting version pins between parents are reported,
and author-declared incompatible mods are checked against the instance and
warned about.

**Cross-source:** `cross_check_mods` (joins the Modrinth and CurseForge
views of an instance by project slug: true duplicates installed from both
sources, single files both sources recognize, mods that also exist on the
other platform, and unidentified jars; also records slug ↔ project-id
pairs in `<dataDir>/prismlauncher-mcp/crossrefs.json`, which the bridge
fork's mod search uses to mark cross-source installs as installed),
`dedupe_mod` (removes the copy from one source of a true duplicate,
keeping the other; backed up first)

**CurseForge:** `search_mods_cf`, `list_mod_files_cf` (browse files; pass a
file id to `install_mod_cf` to pin or roll back), `install_mod_cf` (required dependencies
recursively; files whose authors disabled third-party distribution come back
as `blocked` with a mod-page URL for manual download — no scraping, ever),
`list_blocked_mods`, `resolve_blocked_mods` (sha1-matched placement of
user-downloaded files), `check_mod_updates_cf`, `update_mod_cf` (preserves
`.disabled` state and never downgrades newer betas/alphas). Uses the user's own
API key from `FlameKeyOverride` in `freesmlauncher.cfg` / `prismlauncher.cfg`.

**Modpacks:** `import_modpack` (.mrpack: instance creation from the pack's
declared dependencies, concurrent sha1-verified downloads, `overrides/` +
`client-overrides/` extraction), `install_modpack` (by Modrinth project id:
installed by the app itself as a managed pack when the bridge is up, so the
launcher can check it for updates; otherwise downloaded and imported at the
file level), `import_modpack_cf` (CurseForge zip: instance from the manifest,
every required pinned file installed under the same blocked policy, overrides
extracted)

**Worlds & options:** `list_worlds`, `get_world` (level.dat), `copy_world`,
`backup_world` (zip into the server's backups), `get_options`,
`set_option` (options.txt)

**Servers:** `list_servers`, `add_server`, `remove_server` (servers.dat,
NBT-level edits that preserve unknown fields on existing entries)

**Game:** `launch_instance`, `get_instance_status` (cross-platform Java PID
detection), `tail_log`, `wait_for_event` (survives log rotation/truncation),
`stop_instance`, `list_screenshots`, `get_screenshot`

**Translation (explicit only):** `extract_lang`, `check_lang_consistency`, `build_lang_pack` — see the Translation support section above.

## Connecting an MCP client

See [docs/setup.md](docs/setup.md) for Claude Code, Codex and generic MCP
client configuration.

For AI agents: [docs/agent-guide.md](docs/agent-guide.md) (operating rules, workflows, full tool reference).

## Status

v0.9.1 — Cross-platform (Linux, macOS, Windows) file-level operation for Prism
Launcher and Freesm Launcher is implemented and verified, including instance
creation, Modrinth and CurseForge dependency-aware installs, update checks,
cross-source deduplication (`cross_check_mods`, `dedupe_mod`), modpack
import/export (`.mrpack` and CurseForge zip), local Java discovery/diagnostics,
`servers.dat` editing, and translation support tools. Optional Phase 2 bridge
routing is used automatically when a bridge-enabled launcher is running. A
repeatable smoke test lives in `scripts/smoke.mjs`.

## License

MIT
