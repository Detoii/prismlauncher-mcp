import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const USER_AGENT = "prismlauncher-mcp/0.9.1 (https://github.com/KeiNodens/prismlauncher-mcp)";

export function sha1(buf: Buffer): string {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

export function sha512(buf: Buffer): string {
  return crypto.createHash("sha512").update(buf).digest("hex");
}

export function clampInt(value: number | undefined, fallback: number, min: number, max?: number): number {
  const n = value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback;
  const lo = Math.max(min, n);
  return max !== undefined ? Math.min(lo, max) : lo;
}

export function isExecutableFile(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isDirectoryFollowingLinks(fullPath: string, dirent?: fs.Dirent): boolean {
  if (dirent?.isDirectory()) return true;
  if (dirent && !dirent.isSymbolicLink()) return false;
  try {
    return fs.statSync(fullPath).isDirectory();
  } catch {
    return false;
  }
}

// Walk files recursively under rootDir, following symlinks with a realpath cycle
// guard and ignoring unreadable entries. Calls `onFile(fullPath, relPosix)`.
export function walkFiles(
  rootDir: string,
  onFile: (fullPath: string, relPosix: string) => void,
  skip?: (relPosix: string, isDir: boolean) => boolean,
): void {
  if (!fs.existsSync(rootDir)) return;
  const visitedDirs = new Set<string>();
  const walk = (dir: string) => {
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(real)) return;
    visitedDirs.add(real);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      const isDir = isDirectoryFollowingLinks(full, entry);
      if (skip?.(rel, isDir)) continue;
      if (isDir) {
        walk(full);
      } else {
        try {
          if (!fs.statSync(full).isFile()) continue;
        } catch {
          continue;
        }
        onFile(full, rel);
      }
    }
  };
  walk(rootDir);
}

// Validate a single path segment (instance id, world folder, mod filename, etc.).
// Rejects empty/whitespace-only names, "." / ".." (even with trailing spaces),
// path separators, and control characters.
export function assertSafeName(name: string, label: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.includes("\r") ||
    name.includes("\n")
  ) {
    throw new Error(`invalid ${label}: ${name}`);
  }
  return name;
}

// Sanitize a user-supplied display name into a cross-platform safe directory/file name.
export function sanitizeFileName(name: string, label: string, fallback?: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\0\r\n]/g, "_")
    .replace(/[\s.]+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    if (fallback) return fallback;
    throw new Error(`${label} is empty or invalid after sanitizing`);
  }
  return cleaned;
}

// Resolve a relative path inside baseDir and throw if it escapes baseDir (Zip Slip guard).
export function resolveContainedPath(baseDir: string, relPath: string, allowBase = false): string {
  if (!relPath || relPath.includes("\0")) {
    throw new Error(`invalid relative path: ${relPath}`);
  }
  const normalized = relPath.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`path must be relative: ${relPath}`);
  }
  const base = path.resolve(baseDir);
  const target = path.resolve(base, normalized);
  const rel = path.relative(base, target);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || (!allowBase && rel === "")) {
    throw new Error(`path escapes target directory: ${relPath}`);
  }
  return target;
}
