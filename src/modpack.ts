import AdmZip from "adm-zip";
import fs from "node:fs";
import path from "node:path";
import { gameDir, instanceDir, instanceGameDir, mcpHome, type PrismConfig } from "./config.js";
import { assertSafeName, resolveContainedPath, sha1, sha512, USER_AGENT, walkFiles } from "./fs-utils.js";
import { createInstance, getInstance } from "./instances.js";
import { parsePackwizToml } from "./packwiz.js";
import { audit, requireWritable } from "./safety.js";

// .mrpack (Modrinth pack) import/export, file-level:
// - import: read modrinth.index.json, create instance from dependencies,
//   download each client file (sha1-verified), extract overrides/ then client-overrides/
// - export: emit modrinth.index.json from mmc-pack.json + Modrinth .pw.toml entries,
//   pack remaining game files into overrides/

interface MrpackIndex {
  formatVersion: number;
  game: string;
  name: string;
  versionId?: string;
  summary?: string;
  dependencies: Record<string, string>;
  files: Array<{
    path: string;
    hashes: { sha1: string; sha512?: string };
    downloads: string[];
    env?: { client?: string; server?: string };
    fileSize?: number;
  }>;
}

const DEP_TO_LOADER: Record<string, string> = {
  forge: "forge",
  "fabric-loader": "fabric",
  "quilt-loader": "quilt",
  neoforge: "neoforge",
};

const MR_API = "https://api.modrinth.com/v2";

export async function importModpack(cfg: PrismConfig, mrpackPath: string, nameOverride?: string) {
  requireWritable(cfg);
  if (!fs.existsSync(mrpackPath)) throw new Error(`mrpack not found: ${mrpackPath}`);
  const zip = new AdmZip(mrpackPath);
  const indexEntry = zip.getEntry("modrinth.index.json");
  if (!indexEntry) throw new Error("modrinth.index.json missing — not an .mrpack file");
  const index = JSON.parse(indexEntry.getData().toString("utf8")) as MrpackIndex;
  if (index.game !== "minecraft") throw new Error(`unsupported pack game: ${index.game}`);

  const mcVersion = index.dependencies["minecraft"];
  if (!mcVersion) throw new Error("pack index has no minecraft dependency");
  const loaderKey = Object.keys(DEP_TO_LOADER).find((k) => index.dependencies[k]);
  const name = nameOverride ?? index.name;

  const created = await createInstance(cfg, {
    name,
    mcVersion,
    loader: loaderKey ? DEP_TO_LOADER[loaderKey] : undefined,
    loaderVersion: loaderKey ? index.dependencies[loaderKey] : undefined,
  });
  const mcDir = instanceGameDir(instanceDir(cfg.dataDir, created.id));
  fs.mkdirSync(mcDir, { recursive: true });

  let downloaded = 0;
  let skippedServerOnly = 0;
  const failures: string[] = [];

  // Bounded concurrency (4 workers) so large modpacks import quickly without hammering CDNs.
  const entries = index.files ?? [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      const file = entries[cursor++];
      if (file.env?.client === "unsupported") {
        skippedServerOnly++;
        continue;
      }
      let dest: string;
      try {
        dest = resolveContainedPath(mcDir, file.path);
      } catch {
        failures.push(`${file.path} (unsafe path)`);
        continue;
      }
      const expectedSha1 = file.hashes.sha1.toLowerCase();
      let ok = false;
      for (const url of file.downloads) {
        try {
          const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
          if (!res.ok) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          if (sha1(buf) !== expectedSha1) continue;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, buf);
          ok = true;
          break;
        } catch {
          // try next mirror
        }
      }
      if (ok) downloaded++;
      else failures.push(file.path);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);

  // Extract overrides/ first, then client-overrides/ so client-overrides always wins per the .mrpack spec.
  let overrides = 0;
  const zipEntries = zip.getEntries();
  for (const prefix of ["overrides/", "client-overrides/"]) {
    for (const entry of zipEntries) {
      if (entry.isDirectory) continue;
      const normalized = entry.entryName.replace(/\\/g, "/");
      if (!normalized.startsWith(prefix)) continue;
      const rel = normalized.slice(prefix.length);
      if (!rel) continue;
      let dest: string;
      try {
        dest = resolveContainedPath(mcDir, rel);
      } catch {
        continue; // path traversal guard
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, entry.getData());
      overrides++;
    }
  }

  audit(cfg, "import_modpack", created.id, { mrpackPath, downloaded, failures: failures.length });
  return {
    instance: created.id,
    packName: index.name,
    packVersion: index.versionId,
    mcVersion,
    loader: loaderKey,
    downloaded,
    skippedServerOnly,
    overrides,
    failures,
  };
}

// Download a Modrinth pack's .mrpack by project, for the no-bridge fallback
// of install_modpack. Picks the requested version, else the newest release
// (then beta/alpha), and within it the primary .mrpack file.
interface MrPackVersion {
  id: string;
  version_number: string;
  version_type: string;
  files: { filename: string; url: string; primary: boolean }[];
}

export async function downloadMrpack(cfg: PrismConfig, projectId: string, versionId?: string): Promise<{ file: string; versionNumber: string }> {
  requireWritable(cfg);
  const res = await fetch(`${MR_API}/project/${encodeURIComponent(projectId)}/version`, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`Modrinth versions -> HTTP ${res.status}`);
  const versions = (await res.json()) as MrPackVersion[];
  const packVersions = versions.filter((v) => v.files.some((f) => f.filename.endsWith(".mrpack")));
  if (packVersions.length === 0) throw new Error(`project ${projectId} has no .mrpack versions`);
  const picked = versionId
    ? packVersions.find((v) => v.id === versionId)
    : (packVersions.find((v) => v.version_type === "release") ?? packVersions[0]);
  if (!picked) throw new Error(`pack version not found: ${versionId}`);
  const file = picked.files.find((f) => f.primary && f.filename.endsWith(".mrpack")) ?? picked.files.find((f) => f.filename.endsWith(".mrpack"))!;
  assertSafeName(file.filename, "mrpack filename");
  const dir = path.join(mcpHome(cfg.dataDir), "downloads");
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, file.filename);
  const dl = await fetch(file.url, { headers: { "User-Agent": USER_AGENT } });
  if (!dl.ok) throw new Error(`mrpack download -> HTTP ${dl.status}`);
  fs.writeFileSync(dest, Buffer.from(await dl.arrayBuffer()));
  return { file: dest, versionNumber: picked.version_number };
}

const UID_TO_MRPACK_DEP: Record<string, string> = {
  "net.minecraft": "minecraft",
  "net.minecraftforge": "forge",
  "net.fabricmc.fabric-loader": "fabric-loader",
  "org.quiltmc.quilt-loader": "quilt-loader",
  "net.neoforged": "neoforge",
};

// File-level Modrinth .mrpack export (the no-bridge fallback of export_instance).
// Resolves Modrinth-indexed enabled mods via mods/.index/*.pw.toml download URLs
// and packs remaining game files (configs, non-Modrinth jars, resource packs,
// etc.) into overrides/, excluding logs, crash reports, saves, backups and locks.
export function exportModpack(
  cfg: PrismConfig,
  id: string,
  opts: { name?: string; version?: string; output?: string } = {},
) {
  requireWritable(cfg);
  const inst = getInstance(cfg, id);
  const dependencies: Record<string, string> = {};
  for (const comp of inst.pack?.components ?? []) {
    const depKey = UID_TO_MRPACK_DEP[comp.uid];
    if (depKey && comp.version) dependencies[depKey] = comp.version;
  }
  if (!dependencies.minecraft) {
    throw new Error(`instance ${id} has no net.minecraft component in mmc-pack.json`);
  }

  const mcDir = gameDir(cfg.dataDir, id);
  const modsDir = path.join(mcDir, "mods");
  const indexDir = path.join(modsDir, ".index");
  const files: MrpackIndex["files"] = [];
  const indexedModRelPaths = new Set<string>();

  if (fs.existsSync(indexDir)) {
    for (const entry of fs.readdirSync(indexDir)) {
      if (!entry.endsWith(".pw.toml")) continue;
      const parsed = parsePackwizToml(fs.readFileSync(path.join(indexDir, entry), "utf8"));
      const filename = parsed.filename;
      const url = parsed.downloadUrl;
      if (!filename || !url || !url.startsWith("https://cdn.modrinth.com/")) continue;
      let jarPath: string;
      try {
        jarPath = resolveContainedPath(modsDir, filename);
      } catch {
        continue;
      }
      const relPosix = path.relative(mcDir, jarPath).replace(/\\/g, "/");
      if (indexedModRelPaths.has(relPosix)) continue;
      if (!fs.existsSync(jarPath) || !fs.statSync(jarPath).isFile()) continue;
      const buf = fs.readFileSync(jarPath);
      files.push({
        path: relPosix,
        hashes: { sha1: sha1(buf), sha512: sha512(buf) },
        env: { client: "required", server: "required" },
        downloads: [url],
        fileSize: buf.length,
      });
      indexedModRelPaths.add(relPosix);
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = opts.output ?? path.join(mcpHome(cfg.dataDir), "exports", `${id}-${stamp}.mrpack`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const zip = new AdmZip();
  const packIndex: MrpackIndex = {
    formatVersion: 1,
    game: "minecraft",
    versionId: opts.version ?? "1.0.0",
    name: opts.name ?? inst.name,
    dependencies,
    files,
  };
  zip.addFile("modrinth.index.json", Buffer.from(JSON.stringify(packIndex, null, 2) + "\n", "utf8"));

  const TOP_LEVEL_SKIP = new Set(["logs", "crash-reports", "backups", "saves"]);
  const skip = (rel: string) => {
    const segments = rel.split("/");
    if (TOP_LEVEL_SKIP.has(segments[0])) return true;
    if (segments[0] === "mods" && segments[1] === ".index") return true;
    const name = segments[segments.length - 1];
    if (name.endsWith(".log") || name === "session.lock" || name.endsWith(".lck")) return true;
    if (indexedModRelPaths.has(rel)) return true;
    return false;
  };

  let overrideCount = 0;
  walkFiles(
    mcDir,
    (full, rel) => {
      const parent = path.posix.dirname(rel);
      const zipDir = parent === "." ? "overrides" : `overrides/${parent}`;
      zip.addLocalFile(full, zipDir);
      overrideCount++;
    },
    (rel) => skip(rel),
  );

  zip.writeZip(dest);
  audit(cfg, "export_instance", id, { format: "mrpack", output: dest, indexedMods: files.length, overrideCount });
  return { id, format: "mrpack", output: dest, indexedMods: files.length, overrideCount, viaBridge: false };
}
