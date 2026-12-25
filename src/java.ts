import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PrismConfig } from "./config.js";
import { isDirectoryFollowingLinks, isExecutableFile } from "./fs-utils.js";
import { getSetting } from "./settings.js";

const execFileP = promisify(execFile);

export interface DetectedJava {
  path: string;
  version: string | null;
  vendor?: string;
  arch?: string;
}

// Minecraft's Java requirements: 26.x+ needs 25, 1.20.5+ needs 21,
// 1.18-1.20.4 needs 17, 1.17 needs 16, everything older (including 0.x / alpha / beta) runs on 8.
export function requiredJavaMajor(mcVersion: string): number {
  const trimmed = mcVersion.trim();
  // Snapshot format e.g. 24w14a, 26w01a
  const snap = /^(\d{2})w(\d{2})/i.exec(trimmed);
  if (snap) {
    const yy = Number(snap[1]);
    const ww = Number(snap[2]);
    if (yy >= 26) return 25;
    if (yy > 24 || (yy === 24 && ww >= 14)) return 21;
    if (yy > 21 || (yy === 21 && ww >= 37)) return 17;
    if (yy === 21 && ww >= 19) return 16;
    return 8;
  }
  // Classic/Alpha/Beta strings like "b1.7.3", "a1.2.6", "rd-132211"
  if (/^[a-z]/i.test(trimmed)) return 8;
  const parts = trimmed.split(".").map((s) => Number.parseInt(s, 10));
  const maj = Number.isFinite(parts[0]) ? parts[0] : 0;
  const min = Number.isFinite(parts[1]) ? parts[1] : 0;
  const patch = Number.isFinite(parts[2]) ? parts[2] : 0;
  if (maj === 0) return 8;
  if (maj >= 26) return 25;
  if (maj > 1) return 21;
  if (min > 20 || (min === 20 && patch >= 5)) return 21;
  if (min >= 18) return 17;
  if (min === 17) return 16;
  return 8;
}

export function javaMajor(version: string | null | undefined): number | null {
  if (!version) return null;
  const m = /^(?:1\.)?(\d+)/.exec(version.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function parseJavaVersionOutput(output: string): { version: string | null; vendor?: string; arch?: string } {
  const versionMatch = /version\s+"([^"]+)"/i.exec(output);
  const version = versionMatch ? versionMatch[1] : null;
  let arch: string | undefined;
  if (/64-Bit/i.test(output)) arch = "64";
  else if (/32-Bit|Client VM/i.test(output)) arch = "32";

  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let vendor: string | undefined;
  if (lines.length >= 2) {
    vendor = lines[1].replace(/\s*\(build.*$/i, "").trim() || undefined;
  }
  return { version, vendor, arch };
}

// On Windows, javaw.exe is a GUI subsystem executable that suppresses stdout/stderr,
// so probing `-version` against it yields empty output; probe sibling java.exe instead.
export function resolveProbeBinary(
  javaPath: string,
  platform: NodeJS.Platform = process.platform,
  existsFn: (p: string) => boolean = isExecutableFile,
): string {
  if (platform === "win32" && path.win32.basename(javaPath).toLowerCase() === "javaw.exe") {
    const sibling = path.win32.join(path.win32.dirname(javaPath), "java.exe");
    if (existsFn(sibling)) return sibling;
  }
  return javaPath;
}

export async function probeJava(javaPath: string): Promise<DetectedJava> {
  const probeBin = resolveProbeBinary(javaPath);
  try {
    const { stdout, stderr } = await execFileP(probeBin, ["-version"], { timeout: 5000, windowsHide: true });
    const parsed = parseJavaVersionOutput(`${stderr}\n${stdout}`);
    return { path: javaPath, ...parsed };
  } catch {
    return { path: javaPath, version: null };
  }
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function pathsMatch(a: string, b: string): boolean {
  const ra = safeRealpath(a);
  const rb = safeRealpath(b);
  if (process.platform === "win32") {
    return ra.replace(/\\/g, "/").toLowerCase() === rb.replace(/\\/g, "/").toLowerCase();
  }
  return ra === rb;
}

function pickFirstExecutable(dir: string, binNames: string[]): string | undefined {
  for (const bin of binNames) {
    const cand = path.join(dir, bin);
    if (isExecutableFile(cand)) return cand;
  }
  return undefined;
}

function collectFromJvmDir(root: string, binNames: string[], out: string[], maxDepth = 2): void {
  if (!fs.existsSync(root)) return;
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (!isDirectoryFollowingLinks(full, e)) continue;
      for (const rel of [
        ["bin"],
        ["jre", "bin"],
        ["Contents", "Home", "bin"],
      ]) {
        const hit = pickFirstExecutable(path.join(full, ...rel), binNames);
        if (hit) {
          out.push(hit);
          break;
        }
      }
      if (depth < maxDepth) walk(full, depth + 1);
    }
  };
  walk(root, 1);
}

export async function detectJavas(cfg: PrismConfig): Promise<DetectedJava[]> {
  const isWin = process.platform === "win32";
  const binNames = isWin ? ["javaw.exe", "java.exe"] : ["java"];
  const rawCandidates: string[] = [];

  // 1. Launcher-configured global JavaPath
  const configured = getSetting(cfg, "JavaPath")?.trim();
  if (configured && isExecutableFile(configured)) rawCandidates.push(configured);

  // 2. Launcher-managed Java downloads (<dataDir>/java)
  collectFromJvmDir(path.join(cfg.dataDir, "java"), binNames, rawCandidates, 2);

  // 3. JAVA_HOME
  if (process.env.JAVA_HOME) {
    const hit = pickFirstExecutable(path.join(process.env.JAVA_HOME, "bin"), binNames);
    if (hit) rawCandidates.push(hit);
  }

  // 4. Platform-standard JVM directories
  const home = os.homedir();
  const roots = isWin
    ? [
        path.join(process.env.ProgramFiles || "C:\\Program Files", "Java"),
        path.join(process.env.ProgramFiles || "C:\\Program Files", "Eclipse Adoptium"),
        path.join(process.env.ProgramFiles || "C:\\Program Files", "AdoptOpenJDK"),
        path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft"),
        path.join(process.env.ProgramFiles || "C:\\Program Files", "Zulu"),
      ]
    : process.platform === "darwin"
      ? [
          "/Library/Java/JavaVirtualMachines",
          path.join(home, "Library", "Java", "JavaVirtualMachines"),
          path.join(home, ".sdkman", "candidates", "java"),
        ]
      : [
          "/usr/lib/jvm",
          "/usr/lib64/jvm",
          "/usr/java",
          path.join(home, ".sdkman", "candidates", "java"),
          path.join(home, ".jdks"),
          path.join(home, ".local", "share", "mise", "installs", "java"),
          path.join(home, ".asdf", "installs", "java"),
        ];
  for (const r of roots) collectFromJvmDir(r, binNames, rawCandidates, 1);

  // 5. PATH
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const hit = pickFirstExecutable(dir, binNames);
    if (hit) rawCandidates.push(hit);
  }

  // Deduplicate by resolved realpath, keeping the canonical path so symlinks
  // like /usr/bin/java or java-1.17.0-openjdk-amd64 collapse cleanly.
  const seen = new Map<string, string>();
  for (const cand of rawCandidates) {
    const real = safeRealpath(cand);
    const key = isWin ? real.toLowerCase() : real;
    if (!seen.has(key)) seen.set(key, real);
  }

  const probed = await Promise.all([...seen.values()].map((p) => probeJava(p)));
  probed.sort((a, b) => {
    const ma = javaMajor(a.version) ?? -1;
    const mb = javaMajor(b.version) ?? -1;
    if (mb !== ma) return mb - ma;
    return (
      (b.version ?? "").localeCompare(a.version ?? "", undefined, { numeric: true }) ||
      a.path.localeCompare(b.path)
    );
  });
  return probed;
}
