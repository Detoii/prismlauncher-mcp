import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertSafeName } from "./fs-utils.js";

export interface PrismConfig {
  dataDir: string;
  readOnly: boolean;
  prismExe?: string;
}

export const CONFIG_FILENAMES = ["freesmlauncher.cfg", "prismlauncher.cfg"] as const;

export function hasLauncherConfig(dir: string): boolean {
  return CONFIG_FILENAMES.some((name) => fs.existsSync(path.join(dir, name)));
}

// Resolve the launcher's global config file inside a data directory.
// Prefers an existing freesmlauncher.cfg or prismlauncher.cfg; otherwise
// chooses based on the data directory name.
export function globalCfgPath(dataDir: string): string {
  for (const name of CONFIG_FILENAMES) {
    const candidate = path.join(dataDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  const base = path.basename(dataDir).toLowerCase();
  return path.join(dataDir, base.includes("freesm") ? "freesmlauncher.cfg" : "prismlauncher.cfg");
}

function defaultDataDirCandidates(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return [
      path.join(appData, "PrismLauncher"),
      path.join(appData, "FreesmLauncher"),
    ];
  }
  if (process.platform === "darwin") {
    const appSupport = path.join(home, "Library", "Application Support");
    return [
      path.join(appSupport, "PrismLauncher"),
      path.join(appSupport, "FreesmLauncher"),
    ];
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return [
    path.join(xdgData, "PrismLauncher"),
    path.join(xdgData, "FreesmLauncher"),
    path.join(home, ".var", "app", "org.prismlauncher.PrismLauncher", "data", "PrismLauncher"),
    path.join(home, ".var", "app", "org.freesmlauncher.FreesmLauncher", "data", "FreesmLauncher"),
  ];
}

// Data dir resolution order:
//   --data-dir arg / PRISM_DATA_DIR env -> exe-adjacent UserData/ -> OS default launcher dir
export function loadConfig(argv: string[]): PrismConfig {
  let dataDir: string | undefined;
  let readOnly = process.env.PRISM_MCP_READ_ONLY === "1";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) dataDir = argv[++i];
    if (argv[i] === "--read-only") readOnly = true;
  }
  if (!dataDir) dataDir = process.env.PRISM_DATA_DIR || undefined;
  if (!dataDir) {
    const adjacent = path.join(path.dirname(process.execPath), "UserData");
    if (hasLauncherConfig(adjacent)) dataDir = adjacent;
  }
  if (!dataDir) {
    const candidates = defaultDataDirCandidates();
    dataDir =
      candidates.find((c) => hasLauncherConfig(c)) ??
      candidates.find((c) => fs.existsSync(c)) ??
      candidates[0];
  }
  return {
    dataDir: path.resolve(dataDir),
    readOnly,
    prismExe: process.env.PRISM_EXE || undefined,
  };
}

export function mcpHome(dataDir: string): string {
  return path.join(dataDir, "prismlauncher-mcp");
}

// One-time rename of the state dir from the pre-0.5.0 name (prism-mcp).
// Runs at startup when writable: if the old dir exists and the new one does
// not, move it whole so audit logs, backups, blocked records and lang-work carry over.
export function migrateStateDir(dataDir: string): void {
  const oldDir = path.join(dataDir, "prism-mcp");
  const newDir = mcpHome(dataDir);
  if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
    fs.renameSync(oldDir, newDir);
    console.error(`prismlauncher-mcp: migrated state dir prism-mcp -> prismlauncher-mcp`);
  }
}

export function instancesDir(dataDir: string): string {
  return path.join(dataDir, "instances");
}

export function instanceDir(dataDir: string, id: string): string {
  assertSafeName(id, "instance id");
  return path.join(instancesDir(dataDir), id);
}

// Matches Prism/Freesm's MinecraftInstance::gameRoot(): uses `.minecraft` only
// when it already exists without a `minecraft` sibling; defaults to `minecraft`.
export function instanceGameDir(instDir: string): string {
  const mcDir = path.join(instDir, "minecraft");
  const dotMcDir = path.join(instDir, ".minecraft");
  if (fs.existsSync(dotMcDir) && !fs.existsSync(mcDir)) return dotMcDir;
  return mcDir;
}

export function gameDir(dataDir: string, id: string): string {
  return instanceGameDir(instanceDir(dataDir, id));
}
