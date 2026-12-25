import fs from "node:fs";
import path from "node:path";

// Minimal section-aware parser for packwiz `.index/*.pw.toml` metadata files.
// Supports both TOML basic strings ("...", written by prismlauncher-mcp) and
// TOML literal strings ('...', written by Prism/Freesm Launcher's toml++).

export interface PackwizEntry {
  name?: string;
  filename?: string;
  downloadUrl?: string;
  modrinth?: { modId: string; version?: string };
  curseforge?: { projectId: number; fileId: number };
}

function parseTomlValue(raw: string): string | number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    if (end >= 1) return trimmed.slice(1, end);
    return undefined;
  }
  if (trimmed.startsWith('"')) {
    // Scan for the closing unescaped quote so inline comments after the string are ignored.
    let i = 1;
    while (i < trimmed.length) {
      if (trimmed[i] === "\\") {
        i += 2;
        continue;
      }
      if (trimmed[i] === '"') {
        try {
          return JSON.parse(trimmed.slice(0, i + 1)) as string;
        } catch {
          return trimmed.slice(1, i);
        }
      }
      i++;
    }
    return undefined;
  }
  // Unquoted scalar (strip trailing `# comment`).
  const scalar = trimmed.split("#", 1)[0].trim();
  if (/^-?\d+$/.test(scalar)) return Number(scalar);
  return scalar || undefined;
}

export function parsePackwizToml(text: string): PackwizEntry {
  const sections = new Map<string, Map<string, string | number>>();
  let current = "";
  sections.set(current, new Map());

  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sec = /^\[([^\]]+)\]/.exec(line);
    if (sec) {
      current = sec[1].trim();
      if (!sections.has(current)) sections.set(current, new Map());
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const val = parseTomlValue(line.slice(eq + 1));
    if (key && val !== undefined) sections.get(current)!.set(key, val);
  }

  const root = sections.get("");
  const download = sections.get("download");
  const mr = sections.get("update.modrinth");
  const cf = sections.get("update.curseforge");

  const str = (m: Map<string, string | number> | undefined, k: string) => {
    const v = m?.get(k);
    return typeof v === "string" ? v : undefined;
  };
  const num = (m: Map<string, string | number> | undefined, k: string) => {
    const v = m?.get(k);
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };

  const out: PackwizEntry = {
    name: str(root, "name"),
    filename: str(root, "filename"),
    downloadUrl: str(download, "url"),
  };

  const mrModId = str(mr, "mod-id");
  if (mrModId) {
    out.modrinth = { modId: mrModId, version: str(mr, "version") };
  }

  const cfProj = num(cf, "project-id");
  const cfFile = num(cf, "file-id");
  if (cfProj !== undefined && cfFile !== undefined) {
    out.curseforge = { projectId: cfProj, fileId: cfFile };
  }

  return out;
}

// Remove `.index/*.pw.toml` entries whose `filename` matches `oldBaseFileName`
// (excluding `keepIndexFile` when provided so a freshly written index survives).
export function removeIndexEntriesForFile(
  modsDir: string,
  oldBaseFileName: string,
  keepIndexFile?: string,
): number {
  const indexDir = path.join(modsDir, ".index");
  if (!fs.existsSync(indexDir)) return 0;
  let removed = 0;
  for (const f of fs.readdirSync(indexDir)) {
    if (!f.endsWith(".pw.toml") || f === keepIndexFile) continue;
    try {
      const parsed = parsePackwizToml(fs.readFileSync(path.join(indexDir, f), "utf8"));
      if (parsed.filename === oldBaseFileName) {
        fs.rmSync(path.join(indexDir, f));
        removed++;
      }
    } catch {
      /* ignore unreadable index file */
    }
  }
  return removed;
}
