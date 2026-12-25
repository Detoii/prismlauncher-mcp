import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gameDir, globalCfgPath, instanceDir, type PrismConfig } from "./config.js";
import { assertSafeName, isExecutableFile } from "./fs-utils.js";
import { audit, requireConfirm, requireWritable } from "./safety.js";

const execFileP = promisify(execFile);

function findOnPath(names: string[]): string | undefined {
  for (const name of names) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!dir) continue;
      const cand = path.join(dir, name);
      if (isExecutableFile(cand)) return cand;
    }
  }
  return undefined;
}

function findAppImage(keywords: string[]): string | undefined {
  const dirs = [
    path.join(os.homedir(), "AppImages"),
    path.join(os.homedir(), "Applications"),
    path.join(os.homedir(), ".local", "bin"),
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const kw of keywords) {
      const match = entries.find((f) => {
        const lower = f.toLowerCase();
        return lower.includes(kw) && lower.endsWith(".appimage") && isExecutableFile(path.join(dir, f));
      });
      if (match) return path.join(dir, match);
    }
  }
  return undefined;
}

function findMacAppBundle(isFreesm: boolean): string | undefined {
  const homeApps = path.join(os.homedir(), "Applications");
  const freesmApps = [
    "/Applications/Freesm Launcher.app/Contents/MacOS/freesmlauncher",
    "/Applications/FreesmLauncher.app/Contents/MacOS/freesmlauncher",
    path.join(homeApps, "Freesm Launcher.app", "Contents", "MacOS", "freesmlauncher"),
    path.join(homeApps, "FreesmLauncher.app", "Contents", "MacOS", "freesmlauncher"),
  ];
  const prismApps = [
    "/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher",
    "/Applications/PrismLauncher.app/Contents/MacOS/prismlauncher",
    path.join(homeApps, "Prism Launcher.app", "Contents", "MacOS", "prismlauncher"),
    path.join(homeApps, "PrismLauncher.app", "Contents", "MacOS", "prismlauncher"),
  ];
  const ordered = isFreesm ? [...freesmApps, ...prismApps] : [...prismApps, ...freesmApps];
  return ordered.find((p) => isExecutableFile(p));
}

export function resolveExe(cfg: PrismConfig): string {
  if (cfg.prismExe) return cfg.prismExe;
  const isFreesm = path.basename(globalCfgPath(cfg.dataDir)).toLowerCase().includes("freesm");
  if (process.platform === "win32") {
    const roots = [process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : "", process.env.ProgramFiles || ""].filter(Boolean);
    const pair: [string, string][] = isFreesm
      ? [
          ["FreesmLauncher", "freesmlauncher.exe"],
          ["PrismLauncher", "prismlauncher.exe"],
        ]
      : [
          ["PrismLauncher", "prismlauncher.exe"],
          ["FreesmLauncher", "freesmlauncher.exe"],
        ];
    for (const [folder, exe] of pair) {
      for (const root of roots) {
        const candidate = path.join(root, folder, exe);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return isFreesm ? "freesmlauncher.exe" : "prismlauncher.exe";
  }

  if (process.platform === "darwin") {
    const app = findMacAppBundle(isFreesm);
    if (app) return app;
  }

  const names = isFreesm ? ["freesmlauncher", "prismlauncher"] : ["prismlauncher", "freesmlauncher"];
  const onPath = findOnPath(names);
  if (onPath) return onPath;
  if (process.platform === "linux") {
    const appImage = findAppImage(isFreesm ? ["freesm", "prism"] : ["prism", "freesm"]);
    if (appImage) return appImage;
  }
  return names[0];
}

function logPath(cfg: PrismConfig, id: string): string {
  return path.join(gameDir(cfg.dataDir, id), "logs", "latest.log");
}

function stripTrailingSep(p: string): string {
  return p.length > 1 ? p.replace(/[\\/]+$/, "") : p;
}

// Match an instance directory inside a process arg or cwd on clean path
// boundaries, so `/instances/pack` does not match `/instances/pack2` or
// `/other/instances/pack`.
export function pathMatchesInstance(
  candidate: string,
  instDirPath: string,
  caseInsensitive = process.platform === "win32",
): boolean {
  const norm = (s: string) => {
    const unified = caseInsensitive ? s.replace(/\\/g, "/").toLowerCase() : s;
    return unified;
  };
  const needle = stripTrailingSep(norm(instDirPath));
  if (!needle) return false;
  const hay = norm(candidate);
  let idx = hay.indexOf(needle);
  while (idx !== -1) {
    const before = idx === 0 ? undefined : hay[idx - 1];
    const after = hay[idx + needle.length];
    const beforeOk = before === undefined || "=:;\"' \t".includes(before);
    const afterOk = after === undefined || "/\\:;\"' \t".includes(after);
    if (beforeOk && afterOk) return true;
    idx = hay.indexOf(needle, idx + 1);
  }
  return false;
}

export function isLauncherProcess(argv: string[], comm?: string): boolean {
  const joined = argv.join(" ").toLowerCase();
  if (joined.includes("prismlauncher-mcp")) return false;
  const bin = argv[0] ? path.basename(argv[0]).toLowerCase() : "";
  const commLower = (comm ?? "").trim().toLowerCase();
  if (bin === "node" || bin === "nodejs" || commLower === "node") return false;
  for (const n of [bin, commLower]) {
    if (!n) continue;
    if (n === "prismlauncher" || n === "freesmlauncher") return true;
    if (n === "prismlauncher.exe" || n === "freesmlauncher.exe") return true;
    if (n.endsWith(".appimage") && (n.includes("freesm") || n.includes("prism"))) return true;
  }
  return false;
}

export function parsePsLine(line: string): { pid: number; comm: string; command: string } | null {
  const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isFinite(pid)) return null;
  return { pid, comm: m[2], command: m[3] };
}

export function isLauncherCommand(command: string, comm?: string): boolean {
  const lower = command.toLowerCase();
  if (lower.includes("prismlauncher-mcp")) return false;
  const commLower = (comm ?? "").trim().toLowerCase();
  if (commLower) {
    return (
      commLower === "prismlauncher" ||
      commLower === "freesmlauncher" ||
      commLower === "prismlauncher.exe" ||
      commLower === "freesmlauncher.exe"
    );
  }
  // Only inspect `command` when `comm` was not provided, matching only the
  // leading executable token (allowing spaces in macOS `.app` paths, but not
  // matching a launcher path that appears after an unrelated binary name).
  const trimmed = command.trim();
  return /^(?:\/Applications\/[^/]+\.app\/Contents\/MacOS\/|[^\s-]*\/)?(?:prismlauncher|freesmlauncher)(?:\.exe)?(?:\s|$)/i.test(
    trimmed,
  );
}

export function isJavaCommand(command: string, comm?: string): boolean {
  const commLower = (comm ?? "").trim().toLowerCase();
  if (commLower) {
    return commLower === "java" || commLower === "javaw" || commLower === "java.exe" || commLower === "javaw.exe";
  }
  const trimmed = command.trim();
  return /^(?:\/[^/]*Library\/Application Support\/[^-]*\/|[^\s-]*\/)?javaw?(?:\.exe)?(?:\s|$)/i.test(trimmed);
}

function isJavaProcess(argv: string[], comm?: string): boolean {
  const bin = argv[0] ? path.basename(argv[0]).toLowerCase() : "";
  const commLower = (comm ?? "").trim().toLowerCase();
  return (
    bin === "java" ||
    bin === "javaw" ||
    bin === "java.exe" ||
    bin === "javaw.exe" ||
    commLower === "java" ||
    commLower === "javaw"
  );
}

function readLinuxProc(pid: number): { argv: string[]; comm: string; cwd?: string } | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0) return null;
    const argv = raw.toString("utf8").split("\0").filter(Boolean);
    if (argv.length === 0) return null;
    let comm = "";
    try {
      comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    } catch {
      /* optional */
    }
    let cwd: string | undefined;
    try {
      cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      /* permission or exited */
    }
    return { argv, comm, cwd };
  } catch {
    return null;
  }
}

async function matchingJavaPids(instDirPath: string): Promise<number[]> {
  const needles = [stripTrailingSep(instDirPath)];
  try {
    const real = stripTrailingSep(fs.realpathSync(instDirPath));
    if (!needles.includes(real)) needles.push(real);
  } catch {
    /* ignore if instance dir does not exist yet */
  }

  if (process.platform === "win32") {
    // Query java/javaw processes and apply path-boundary matching in JS so
    // symlinks, drive-letter casing, and sibling prefixes (pack vs pack2) behave accurately.
    const ps = [
      "@(Get-CimInstance Win32_Process -Filter \"Name='javaw.exe' OR Name='java.exe'\"",
      "| Select-Object ProcessId, CommandLine) | ConvertTo-Json -Compress",
    ].join(" ");
    try {
      const { stdout } = await execFileP("powershell.exe", ["-NoProfile", "-Command", ps], { windowsHide: true });
      const trimmed = stdout.trim();
      if (!trimmed) return [];
      const raw = JSON.parse(trimmed) as
        | { ProcessId?: number; CommandLine?: string | null }
        | Array<{ ProcessId?: number; CommandLine?: string | null }>;
      const list = Array.isArray(raw) ? raw : [raw];
      const pids: number[] = [];
      for (const proc of list) {
        if (typeof proc.ProcessId !== "number" || !proc.CommandLine) continue;
        if (needles.some((needle) => pathMatchesInstance(proc.CommandLine!, needle, true))) {
          pids.push(proc.ProcessId);
        }
      }
      return pids;
    } catch {
      return [];
    }
  }

  if (process.platform === "linux") {
    const pids: number[] = [];
    let entries: string[];
    try {
      entries = fs.readdirSync("/proc");
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      const proc = readLinuxProc(pid);
      if (!proc || !isJavaProcess(proc.argv, proc.comm)) continue;
      const hit = needles.some(
        (needle) =>
          (proc.cwd !== undefined && pathMatchesInstance(proc.cwd, needle)) ||
          proc.argv.some((arg) => pathMatchesInstance(arg, needle)),
      );
      if (hit) pids.push(pid);
    }
    return pids;
  }

  // macOS / other POSIX fallback via ps (ucomm + full command so spaces in
  // `/Applications/Prism Launcher.app` and `Application Support` do not break matching).
  try {
    const { stdout } = await execFileP("ps", ["-ax", "-o", "pid=,ucomm=,command="]);
    const pids: number[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const parsed = parsePsLine(line);
      if (!parsed || parsed.pid === process.pid) continue;
      if (!isJavaCommand(parsed.command, parsed.comm)) continue;
      if (needles.some((needle) => pathMatchesInstance(parsed.command, needle))) pids.push(parsed.pid);
    }
    return pids;
  } catch {
    return [];
  }
}

export async function isLauncherRunning(): Promise<boolean> {
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileP(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "if (Get-Process prismlauncher,freesmlauncher -ErrorAction SilentlyContinue) { 'yes' }",
        ],
        { windowsHide: true },
      );
      return stdout.includes("yes");
    } catch {
      return false;
    }
  }

  if (process.platform === "linux") {
    try {
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        const proc = readLinuxProc(pid);
        if (proc && isLauncherProcess(proc.argv, proc.comm)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  try {
    const { stdout } = await execFileP("ps", ["-ax", "-o", "pid=,ucomm=,command="]);
    for (const line of stdout.split(/\r?\n/)) {
      const parsed = parsePsLine(line);
      if (!parsed || parsed.pid === process.pid) continue;
      if (isLauncherCommand(parsed.command, parsed.comm)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function launchInstance(
  cfg: PrismConfig,
  id: string,
  opts: { world?: string; server?: string; profile?: string; offline?: string } = {},
) {
  requireWritable(cfg);
  const dir = instanceDir(cfg.dataDir, id);
  if (!fs.existsSync(dir)) throw new Error(`instance not found: ${id}`);
  const exe = resolveExe(cfg);
  const args = ["--dir", cfg.dataDir, "--launch", id];
  if (opts.server) args.push("--server", opts.server);
  if (opts.world) args.push("--world", opts.world);
  if (opts.profile) args.push("--profile", opts.profile);
  if (opts.offline) args.push("--offline", opts.offline);

  await new Promise<void>((resolve, reject) => {
    const child = spawn(exe, args, { detached: true, stdio: "ignore" });
    child.once("error", (err) => {
      reject(new Error(`failed to launch ${exe}: ${err.message} (set PRISM_EXE to the launcher executable path)`));
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });

  audit(cfg, "launch_instance", id, opts);
  return { launched: id, exe, args, note: "Launcher starts the game asynchronously; poll get_instance_status / wait_for_event" };
}

export async function getInstanceStatus(cfg: PrismConfig, id: string) {
  const dir = instanceDir(cfg.dataDir, id);
  const pids = await matchingJavaPids(dir);
  const lp = logPath(cfg, id);
  const logExists = fs.existsSync(lp);
  const logMtime = logExists ? fs.statSync(lp).mtime.toISOString() : undefined;
  let lastLines: string[] = [];
  if (logExists) {
    const text = fs.readFileSync(lp, "utf8");
    lastLines = text.split(/\r?\n/).filter(Boolean).slice(-5);
  }
  return {
    id,
    running: pids.length > 0,
    pids,
    logExists,
    logMtime,
    lastLogLines: lastLines,
  };
}

export function tailLog(cfg: PrismConfig, id: string, lines = 100): string {
  const lp = logPath(cfg, id);
  if (!fs.existsSync(lp)) return "";
  const count = Math.floor(lines);
  if (!Number.isFinite(count) || count <= 0) return "";
  const all = fs.readFileSync(lp, "utf8").split(/\r?\n/);
  if (all.length > 0 && all[all.length - 1] === "") all.pop();
  return all.slice(-count).join("\n");
}

export async function waitForEvent(
  cfg: PrismConfig,
  id: string,
  pattern: string,
  timeoutMs = 120_000,
): Promise<{ matched: boolean; line?: string; waitedMs: number }> {
  const lp = logPath(cfg, id);
  const started = Date.now();
  const re = new RegExp(pattern, "i");
  let offset = 0;
  let lastIno = 0;
  try {
    const st = fs.statSync(lp);
    offset = st.size;
    lastIno = st.ino;
  } catch {
    /* log does not exist yet */
  }
  let remainder = "";
  while (Date.now() - started < timeoutMs) {
    try {
      const st = fs.statSync(lp);
      const replaced = lastIno !== 0 && st.ino !== 0 && st.ino !== lastIno;
      if (replaced || st.size < offset) {
        // Log rotated/replaced on a fresh launch; read from the start of the new file.
        offset = 0;
        remainder = "";
      }
      lastIno = st.ino;
      if (st.size > offset) {
        const fd = fs.openSync(lp, "r");
        let chunk = "";
        try {
          const buf = Buffer.alloc(st.size - offset);
          const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset);
          offset += bytesRead;
          chunk = buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
        const parts = (remainder + chunk).split(/\r?\n/);
        remainder = parts.pop() ?? "";
        for (const line of parts) {
          if (re.test(line)) return { matched: true, line, waitedMs: Date.now() - started };
        }
        if (remainder && re.test(remainder)) {
          return { matched: true, line: remainder, waitedMs: Date.now() - started };
        }
      }
    } catch (err) {
      // Ignore ENOENT during Log4j log rotation and retry on the next tick.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(1000, remaining)));
  }
  return { matched: false, waitedMs: Date.now() - started };
}

export async function stopInstance(cfg: PrismConfig, id: string, confirm?: boolean) {
  requireWritable(cfg);
  requireConfirm("stop_instance", confirm);
  const dir = instanceDir(cfg.dataDir, id);
  const pids = await matchingJavaPids(dir);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      if (process.platform === "win32") {
        await execFileP("taskkill.exe", ["/PID", String(pid)], { windowsHide: true }).catch(() => undefined);
      }
    }
  }
  audit(cfg, "stop_instance", id, { pids });
  return { stopped: id, pids };
}

export function listScreenshots(cfg: PrismConfig, id: string) {
  const dir = path.join(gameDir(cfg.dataDir, id), "screenshots");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".png"))
    .sort()
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { file: f, size: st.size, mtime: st.mtime.toISOString() };
    });
}

export function getScreenshot(cfg: PrismConfig, id: string, file: string) {
  assertSafeName(file, "screenshot name");
  const p = path.join(gameDir(cfg.dataDir, id), "screenshots", file);
  if (!fs.existsSync(p)) throw new Error(`screenshot not found: ${file}`);
  return { base64: fs.readFileSync(p).toString("base64"), mimeType: "image/png" };
}
