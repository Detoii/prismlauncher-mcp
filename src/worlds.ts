import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import AdmZip from "adm-zip";
import nbt from "prismarine-nbt";
import { gameDir, instanceDir, mcpHome, type PrismConfig } from "./config.js";
import { assertSafeName, isDirectoryFollowingLinks, sanitizeFileName } from "./fs-utils.js";
import { audit, backupFiles, requireWritable } from "./safety.js";

// Read-only world inspection (level.dat) plus options.txt get/set.
// Writes to level.dat itself are intentionally out of scope for v1
// (gamerules live in the NBT; a wrong write corrupts the world).

function savesDir(cfg: PrismConfig, instanceId: string): string {
  return path.join(gameDir(cfg.dataDir, instanceId), "saves");
}

interface LevelData {
  name?: string;
  version?: string;
  gameType?: number;
  difficulty?: number;
  dataVersion?: number;
  seed?: string;
  lastPlayed?: string;
  generatorName?: string;
}

async function readLevel(worldDir: string): Promise<LevelData> {
  const p = path.join(worldDir, "level.dat");
  const raw = fs.readFileSync(p);
  const buf = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
  const { parsed } = await nbt.parse(buf);
  // NBT trees are loosely typed; treat the Data compound as a plain record.
  const data: any = (parsed as any).value.Data.value;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  return {
    name: str(data.LevelName?.value),
    version: str(data.Version?.value?.Name?.value),
    gameType: num(data.GameType?.value),
    difficulty: num(data.Difficulty?.value),
    dataVersion: num(data.DataVersion?.value),
    seed: data.WorldGenSettings?.value?.seed?.value?.toString() ?? data.RandomSeed?.value?.toString(),
    lastPlayed: (() => {
      const ms = data.LastPlayed?.value !== undefined ? Number(data.LastPlayed.value) : NaN;
      return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
    })(),
    generatorName: str(data.generatorName?.value),
  };
}

export async function listWorlds(cfg: PrismConfig, instanceId: string) {
  const dir = savesDir(cfg, instanceId);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const wd = path.join(dir, e.name);
    if (!isDirectoryFollowingLinks(wd, e)) continue;
    if (!fs.existsSync(path.join(wd, "level.dat"))) continue;
    try {
      out.push({ folder: e.name, ...(await readLevel(wd)) });
    } catch {
      out.push({ folder: e.name, error: "level.dat could not be parsed" });
    }
  }
  return out;
}

export async function getWorld(cfg: PrismConfig, instanceId: string, world: string) {
  assertSafeName(world, "world name");
  const wd = path.join(savesDir(cfg, instanceId), world);
  if (!fs.existsSync(path.join(wd, "level.dat"))) throw new Error(`world not found: ${world}`);
  return { folder: world, dir: wd, ...(await readLevel(wd)) };
}

// ---- options.txt (key:value lines) ----

function optionsPath(cfg: PrismConfig, instanceId: string): string {
  return path.join(gameDir(cfg.dataDir, instanceId), "options.txt");
}

export function getOptions(cfg: PrismConfig, instanceId: string): Record<string, string> {
  const p = optionsPath(cfg, instanceId);
  if (!fs.existsSync(p)) return {};
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

export function setOption(cfg: PrismConfig, instanceId: string, key: string, value: string) {
  requireWritable(cfg);
  if (!key || /[\r\n:]/.test(key) || /[\r\n]/.test(value)) {
    throw new Error("options.txt key must be non-empty without ':' or newlines, and value must not contain newlines");
  }
  const inst = instanceDir(cfg.dataDir, instanceId);
  if (!fs.existsSync(inst)) throw new Error(`instance not found: ${instanceId}`);
  const p = optionsPath(cfg, instanceId);
  const lines = fs.existsSync(p) ? fs.readFileSync(p, "utf8").split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  backupFiles(cfg, [p]);
  let found = false;
  const next = lines.map((line) => {
    const i = line.indexOf(":");
    if (i > 0 && line.slice(0, i) === key) {
      found = true;
      return `${key}:${value}`;
    }
    return line;
  });
  if (!found) next.push(`${key}:${value}`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, next.join("\n") + "\n", "utf8");
  audit(cfg, "set_option", instanceId, { key, value });
  return { key, value };
}

export function copyWorld(cfg: PrismConfig, instanceId: string, world: string, newName: string) {
  requireWritable(cfg);
  assertSafeName(world, "world name");
  const src = path.join(savesDir(cfg, instanceId), world);
  if (!fs.existsSync(path.join(src, "level.dat"))) throw new Error(`world not found: ${world}`);
  const safe = sanitizeFileName(newName, "new world name");
  const dest = path.join(savesDir(cfg, instanceId), safe);
  if (fs.existsSync(dest)) throw new Error(`world already exists: ${safe}`);
  fs.cpSync(fs.realpathSync(src), dest, { recursive: true });
  // The copy must not inherit a stale session lock from the source world.
  fs.rmSync(path.join(dest, "session.lock"), { force: true });
  audit(cfg, "copy_world", instanceId, { world, newName: safe });
  return { instance: instanceId, world: safe, copiedFrom: world, dir: dest };
}

export function backupWorld(cfg: PrismConfig, instanceId: string, world: string) {
  requireWritable(cfg);
  assertSafeName(world, "world name");
  const src = path.join(savesDir(cfg, instanceId), world);
  if (!fs.existsSync(path.join(src, "level.dat"))) throw new Error(`world not found: ${world}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const destDir = path.join(mcpHome(cfg.dataDir), "backups", "worlds");
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, `${instanceId}-${world}-${stamp}.zip`);
  const zip = new AdmZip();
  zip.addLocalFolder(src);
  zip.writeZip(dest);
  audit(cfg, "backup_world", instanceId, { world, backup: dest });
  return { instance: instanceId, world, backup: dest };
}
