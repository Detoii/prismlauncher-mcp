// Unit tests for the pure helpers and file-level operations, run against built dist/ output.
//   npm test
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import AdmZip from "adm-zip";
import nbt from "prismarine-nbt";

import { globalCfgPath, instanceDir, instanceGameDir, loadConfig } from "../dist/config.js";
import {
  cfFingerprint,
  checkModUpdatesCf,
  fileMatches,
  fileSha1,
  importModpackCf,
  isBlocked,
  isCfPickDowngrade,
  parseCfIndex,
  parseCfLoader,
  resolveModFileOnDisk,
  selectCfFile,
  updateModCf,
} from "../dist/curseforge.js";
import { assertSafeName, resolveContainedPath, sanitizeFileName } from "../dist/fs-utils.js";
import {
  isJavaCommand,
  isLauncherCommand,
  isLauncherProcess,
  launchInstance,
  parsePsLine,
  pathMatchesInstance,
  resolveExe,
  tailLog,
  waitForEvent,
} from "../dist/game.js";
import { iniGet, iniSection, iniSet, parseIni, stringifyIni } from "../dist/ini.js";
import { cloneInstance, deleteInstance, getInstance, listInstances } from "../dist/instances.js";
import { javaMajor, parseJavaVersionOutput, pathsMatch, requiredJavaMajor, resolveProbeBinary } from "../dist/java.js";
import { compareLang, parseLangProps, placeholdersOf } from "../dist/lang.js";
import { resolveLoaderVersion, resolveLwjgl } from "../dist/meta.js";
import { exportModpack } from "../dist/modpack.js";
import { classifyDep, isMrPickDowngrade, readInstalledIds, removeMod, updateMod } from "../dist/modrinth.js";
import { parsePackwizToml, removeIndexEntriesForFile } from "../dist/packwiz.js";
import { backupFiles } from "../dist/safety.js";
import { addToTree, removeFromTree, serversFromTree } from "../dist/servers.js";
import { getSetting, getSettings } from "../dist/settings.js";
import { backupWorld, copyWorld, getWorld, setOption } from "../dist/worlds.js";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ini round-trip preserves sections and values without leading blank line", () => {
  const src = "[General]\nname=My Instance\niconKey=default\n\n[UI]\ntheme=dark\n";
  const ini = parseIni(src);
  assert.equal(iniGet(ini, "General", "name"), "My Instance");
  iniSet(ini, "General", "name", "Renamed");
  const out = stringifyIni(ini);
  assert.equal(out.startsWith("[General]\n"), true);
  assert.match(out, /name=Renamed/);
  assert.match(out, /\[UI\]\ntheme=dark/);
});

test("ini parser ignores comments, supports unsectioned legacy General fallback, and rejects newlines", () => {
  const ini = parseIni("; comment\n# also a comment\n\nlegacyKey=legacyVal\n[General]\na=1\n");
  assert.equal(iniGet(ini, "General", "a"), "1");
  assert.equal(iniGet(ini, "General", "legacyKey"), "legacyVal");
  assert.throws(() => iniSet(ini, "General", "k", "bad\nvalue"));
  assert.throws(() => iniSet(ini, "General", "bad=key", "v"));
  assert.throws(() => iniSet(ini, "General", "   ", "v"));
});

const FORGE_LIKE = [
  { version: "47.4.28", recommended: true, releaseTime: "2026-01-01", requires: [{ uid: "net.minecraft", equals: "1.20.1" }] },
  { version: "47.4.0", recommended: false, releaseTime: "2023-06-01", requires: [{ uid: "net.minecraft", equals: "1.20.1" }] },
  { version: "43.2.14", recommended: true, releaseTime: "2023-01-01", requires: [{ uid: "net.minecraft", equals: "1.19.2" }] },
];

test("resolveLoaderVersion prefers the recommended build for the MC version", () => {
  assert.equal(resolveLoaderVersion(FORGE_LIKE, "1.20.1").version, "47.4.28");
  assert.equal(resolveLoaderVersion(FORGE_LIKE, "1.19.2").version, "43.2.14");
});

test("resolveLoaderVersion honors an explicit version, rejects unknown ones, and does not pick wrong MC for pinned loaders", () => {
  assert.equal(resolveLoaderVersion(FORGE_LIKE, "1.20.1", "47.4.0").version, "47.4.0");
  assert.throws(() => resolveLoaderVersion(FORGE_LIKE, "1.20.1", "99.0.0"));
  // Forge pins net.minecraft, so an unsupported MC version must throw instead of picking 1.20.1's build.
  assert.throws(() => resolveLoaderVersion(FORGE_LIKE, "1.21.99"));
  // Fabric-like entries (no net.minecraft pins) are MC-agnostic and still resolve.
  const fabricLike = [
    { version: "0.16.10", recommended: true, releaseTime: "2026-01-01" },
    { version: "0.16.9", recommended: false, releaseTime: "2025-12-01" },
  ];
  assert.equal(resolveLoaderVersion(fabricLike, "1.21.99").version, "0.16.10");
});

test("resolveLwjgl reads suggests/equals from the minecraft entry", () => {
  assert.equal(resolveLwjgl({ version: "1.20.1", requires: [{ uid: "org.lwjgl3", suggests: "3.3.1" }] }), "3.3.1");
  assert.equal(resolveLwjgl({ version: "1.7.10", requires: [] }), undefined);
});

test("placeholdersOf extracts printf args (including width/precision), section codes and braces", () => {
  assert.deepEqual(
    placeholdersOf("Hello %s, you have %2$d %.1f %02d \u00a7a{0}"),
    ["%.1f", "%02d", "%2$d", "%s", "\u00a7a", "{0}"].sort(),
  );
});

test("compareLang reports missing, extra, mismatch and identical", () => {
  const src = { a: "Hi %s", b: "Bye", c: "\u00a7cRed", d: "Same" };
  const tr = { a: "やあ", b: "バイ", c: "\u00a7c赤", d: "Same", e: "extra" };
  const diff = compareLang(src, tr);
  assert.deepEqual(diff.missing, []);
  assert.deepEqual(diff.extra, ["e"]);
  assert.equal(diff.placeholderMismatch.length, 1);
  assert.equal(diff.placeholderMismatch[0].key, "a");
  assert.deepEqual(diff.identicalValues, ["d"]);
});

test("parseLangProps reads legacy .lang files", () => {
  const out = parseLangProps("# comment\nitem.demo.name=Demo\n\nfoo=bar=baz\n");
  assert.equal(out["item.demo.name"], "Demo");
  assert.equal(out["foo"], "bar=baz");
});

const CF_FILES = [
  { id: 101, modId: 1, fileName: "a-beta.jar", releaseType: 2, fileDate: "2026-02-01", gameVersions: ["1.20.1", "Forge"], downloadUrl: "https://x", isAvailable: true, hashes: [{ algo: 1, value: "AA" }], dependencies: [] },
  { id: 100, modId: 1, fileName: "a-release.jar", releaseType: 1, fileDate: "2026-01-01", gameVersions: ["1.20.1", "Forge"], downloadUrl: "https://x", isAvailable: true, hashes: [], dependencies: [] },
  { id: 102, modId: 1, fileName: "a-fabric.jar", releaseType: 1, fileDate: "2026-03-01", gameVersions: ["1.20.1", "Fabric"], downloadUrl: null, isAvailable: false, hashes: [], dependencies: [] },
  { id: 99, modId: 1, fileName: "a-old.jar", releaseType: 1, fileDate: "2025-01-01", gameVersions: ["1.19.2", "Forge"], downloadUrl: "https://x", isAvailable: true, hashes: [], dependencies: [] },
];

test("selectCfFile prefers release over newer beta for the same mc+loader", () => {
  assert.equal(selectCfFile(CF_FILES, "1.20.1", "forge").fileName, "a-release.jar");
});

test("fileMatches / isBlocked / fileSha1 basics", () => {
  assert.equal(fileMatches(CF_FILES[2], "1.20.1", "FABRIC"), true);
  assert.equal(fileMatches(CF_FILES[3], "1.20.1", "forge"), false);
  assert.equal(isBlocked(CF_FILES[2]), true);
  assert.equal(isBlocked(CF_FILES[0]), false);
  assert.equal(fileSha1(CF_FILES[0]), "aa");
});

test("classifyDep: install / skip / conflict", () => {
  assert.equal(classifyDep(undefined, undefined), "install");
  assert.equal(classifyDep("v1", undefined), "skip");
  assert.equal(classifyDep("v1", "v1"), "skip");
  assert.equal(classifyDep("v1", "v2"), "conflict");
});

test("isMrPickDowngrade prevents downgrading a newer beta to an older release", () => {
  const beta = { id: "v2", date_published: "2026-03-01T00:00:00Z" };
  const olderRel = { id: "v1", date_published: "2026-02-01T00:00:00Z" };
  const newerRel = { id: "v3", date_published: "2026-04-01T00:00:00Z" };
  assert.equal(isMrPickDowngrade(beta, olderRel), true);
  assert.equal(isMrPickDowngrade(beta, newerRel), false);
  assert.equal(isMrPickDowngrade(beta, beta), false);
});

test("readInstalledIds, parseCfIndex, and removeMod support both double-quoted and Prism GUI single-quoted .pw.toml", (t) => {
  const dataDir = makeTempDir(t, "idx-");
  const instDir = path.join(dataDir, "instances", "demo");
  const mods = path.join(instDir, "minecraft", "mods");
  fs.mkdirSync(path.join(mods, ".index"), { recursive: true });
  fs.writeFileSync(path.join(mods, "a.jar"), Buffer.from("a"));
  fs.writeFileSync(path.join(mods, "c.jar"), Buffer.from("c"));
  fs.writeFileSync(path.join(mods, ".index", "a.pw.toml"), 'name = "a"\nfilename = "a.jar"\n\n[update]\n[update.modrinth]\nmod-id = "AbCd1234"\nversion = "v1"\n');
  fs.writeFileSync(path.join(mods, ".index", "b.pw.toml"), "name = 'b'\nfilename = 'b.jar'\n\n[update]\n[update.curseforge]\nfile-id = 4770828\nproject-id = 248787\n");
  fs.writeFileSync(path.join(mods, ".index", "c.pw.toml"), "name = 'c'\nfilename = 'c.jar'\n\n[download]\nurl = 'https://cdn.modrinth.com/data/GuiModId/versions/1/c.jar'\n\n[update.modrinth]\nmod-id = 'GuiModId'\nversion = 'v9'\n");
  const ids = readInstalledIds(mods);
  assert.equal(ids.get("AbCd1234")?.source, "modrinth");
  assert.equal(ids.get("GuiModId")?.source, "modrinth");
  assert.equal(ids.get("248787")?.source, "curseforge");

  const guiEntry = parsePackwizToml(fs.readFileSync(path.join(mods, ".index", "c.pw.toml"), "utf8"));
  assert.equal(guiEntry.filename, "c.jar");
  assert.equal(guiEntry.downloadUrl, "https://cdn.modrinth.com/data/GuiModId/versions/1/c.jar");
  assert.deepEqual(parseCfIndex(fs.readFileSync(path.join(mods, ".index", "b.pw.toml"), "utf8"), "b"), {
    slug: "b",
    fileName: "b.jar",
    fileId: 4770828,
    projectId: 248787,
  });

  // Removing a single-quoted GUI-installed mod must also remove its .pw.toml index.
  removeMod({ dataDir, readOnly: false }, "demo", "c.jar", true);
  assert.equal(fs.existsSync(path.join(mods, ".index", "c.pw.toml")), false);
});

test("parseCfLoader splits loader id and version", () => {
  assert.deepEqual(parseCfLoader("forge-47.4.28"), { loader: "forge", version: "47.4.28" });
  assert.deepEqual(parseCfLoader("neoforge-21.1.200"), { loader: "neoforge", version: "21.1.200" });
  assert.deepEqual(parseCfLoader("fabric-0.16.14"), { loader: "fabric", version: "0.16.14" });
});

test("parseCfIndex reads curseforge update entries", () => {
  const toml = 'name = "x"\nfilename = "x-1.0.jar"\n\n[update]\n[update.curseforge]\nfile-id = 4605078\nproject-id = 248787\n';
  assert.deepEqual(parseCfIndex(toml, "x"), { slug: "x", fileName: "x-1.0.jar", fileId: 4605078, projectId: 248787 });
  assert.equal(parseCfIndex('filename = "y.jar"\n', "y"), undefined);
});

test("servers tree add/list/remove round trip, including empty TAG_End list", async () => {
  // Minecraft writes empty server lists with list element type "end".
  const emptyEndTree = { type: "compound", name: "", value: { servers: { type: "list", value: { type: "end", value: [] } } } };
  addToTree(emptyEndTree, "Alpha", "mc.example.com");
  addToTree(emptyEndTree, "Beta", "192.0.2.1:25565");
  const serialized = await nbt.writeUncompressed(emptyEndTree, "big");
  const { parsed } = await nbt.parse(serialized);
  assert.deepEqual(serversFromTree(parsed), [
    { name: "Alpha", ip: "mc.example.com" },
    { name: "Beta", ip: "192.0.2.1:25565" },
  ]);
  assert.equal(removeFromTree(parsed, { name: "Alpha" }), 1);
  assert.deepEqual(serversFromTree(parsed), [{ name: "Beta", ip: "192.0.2.1:25565" }]);
  assert.equal(removeFromTree(parsed, { ip: "203.0.113.9" }), 0);
});

test("cfFingerprint matches MurmurHash2 seed-1 vectors across tail lengths and ignores whitespace", () => {
  // MurmurHash2("", seed 1) finalization constant.
  assert.equal(cfFingerprint(Buffer.alloc(0)), 0x5bd15e36);
  // Test all remainder lengths mod 4 (1, 2, 3, 4, 5) with whitespace interspersed.
  for (const s of ["a", "ab", "abc", "abcd", "abcde", "jei-1.20.1-forge"]) {
    const plain = cfFingerprint(Buffer.from(s, "utf8"));
    const spaced = cfFingerprint(Buffer.from(` ${s.slice(0, 1)}\t${s.slice(1)}\r\n `, "utf8"));
    assert.equal(spaced, plain);
  }
  assert.notEqual(
    cfFingerprint(Buffer.from("jei-1.20.1-quilt", "utf8")),
    cfFingerprint(Buffer.from("jei-1.20.1-forge", "utf8")),
  );
});

test("isCfPickDowngrade compares timestamps accurately and only fires for older picks", () => {
  const files = [
    { id: 10, fileDate: "2026-01-01T00:00:00Z" },
    { id: 11, fileDate: "2026-01-01T00:00:00.500Z" },
    { id: 12, fileDate: "2026-02-01T00:00:00Z" },
  ];
  assert.equal(isCfPickDowngrade(files, 11, files[0]), true);
  assert.equal(isCfPickDowngrade(files, 10, files[1]), false);
  assert.equal(isCfPickDowngrade(files, 12, files[1]), true);
  assert.equal(isCfPickDowngrade(files, 10, files[0]), false);
  assert.equal(isCfPickDowngrade(files, 99, files[0]), false);
});

test("path safety helpers reject empty, '.', '..', trailing-space dots, separators, and zip-slip escapes", async (t) => {
  for (const bad of ["", "   ", ".", "..", ". ", ".. ", "a/b", "a\\b", "a\0b", "a\nb"]) {
    assert.throws(() => assertSafeName(bad, "name"));
  }
  assert.equal(assertSafeName("my-pack_1.21", "name"), "my-pack_1.21");
  assert.equal(sanitizeFileName("My Pack...", "name"), "My Pack");
  assert.equal(sanitizeFileName("My Pack. .", "name"), "My Pack");
  assert.throws(() => sanitizeFileName("...", "name"));

  const base = makeTempDir(t, "contain-");
  assert.equal(resolveContainedPath(base, "mods/sodium.jar"), path.join(base, "mods", "sodium.jar"));
  // Valid filename starting with ".." inside baseDir must NOT be falsely rejected.
  assert.equal(resolveContainedPath(base, "..foo.jar"), path.join(base, "..foo.jar"));
  assert.throws(() => resolveContainedPath(base, "../escape.jar"));
  assert.throws(() => resolveContainedPath(base, `../${path.basename(base)}-evil/pwn.jar`));
  assert.throws(() => resolveContainedPath(base, "/etc/passwd"));
  assert.throws(() => resolveContainedPath(base, "C:\\Windows\\win.ini"));
  assert.throws(() => resolveContainedPath(base, "."));

  // delete_instance & world operations must never accept "." or ""
  assert.throws(() => instanceDir(base, "."));
  assert.throws(() => instanceDir(base, ""));
  assert.throws(() => deleteInstance({ dataDir: base, readOnly: false }, ".", true));
  assert.throws(() => copyWorld({ dataDir: base, readOnly: false }, "demo", "..", "copy"));
  assert.throws(() => backupWorld({ dataDir: base, readOnly: false }, "demo", "../evil"));
  await assert.rejects(() => getWorld({ dataDir: base, readOnly: true }, "demo", "."));
});

test("globalCfgPath, loadConfig, and resolveExe support Freesm and Prism", (t) => {
  const freesmDir = makeTempDir(t, "FreesmLauncher-");
  assert.equal(path.basename(globalCfgPath(freesmDir)), "freesmlauncher.cfg");
  fs.writeFileSync(path.join(freesmDir, "freesmlauncher.cfg"), "[General]\nLanguage=en_US\n");
  assert.equal(getSetting({ dataDir: freesmDir, readOnly: true }, "Language"), "en_US");
  assert.deepEqual(getSettings({ dataDir: freesmDir, readOnly: true }), { Language: "en_US" });

  const prismDir = makeTempDir(t, "PrismLauncher-");
  fs.writeFileSync(path.join(prismDir, "prismlauncher.cfg"), "[General]\nLanguage=ja_JP\n");
  assert.equal(path.basename(globalCfgPath(prismDir)), "prismlauncher.cfg");
  assert.equal(getSetting({ dataDir: prismDir, readOnly: true }, "Language"), "ja_JP");

  const cfg = loadConfig(["--data-dir", freesmDir, "--read-only"]);
  assert.equal(cfg.dataDir, path.resolve(freesmDir));
  assert.equal(cfg.readOnly, true);
  assert.equal(resolveExe({ ...cfg, prismExe: "/custom/launcher" }), "/custom/launcher");
});

test("instanceGameDir matches Prism/Freesm .minecraft fallback", (t) => {
  const d1 = makeTempDir(t, "inst-mc-");
  assert.equal(path.basename(instanceGameDir(d1)), "minecraft");

  const d2 = makeTempDir(t, "inst-dotmc-");
  fs.mkdirSync(path.join(d2, ".minecraft"));
  assert.equal(path.basename(instanceGameDir(d2)), ".minecraft");

  fs.mkdirSync(path.join(d2, "minecraft"));
  assert.equal(path.basename(instanceGameDir(d2)), "minecraft");
});

test("pathMatchesInstance enforces boundaries and case-insensitive Windows matching", () => {
  const inst = "/home/user/.local/share/FreesmLauncher/instances/pack";
  assert.equal(pathMatchesInstance(inst, inst, false), true);
  assert.equal(pathMatchesInstance(`${inst}/minecraft`, inst, false), true);
  assert.equal(pathMatchesInstance(`-Djava.library.path=${inst}/natives`, inst, false), true);
  assert.equal(pathMatchesInstance(`/x.jar:${inst}/libraries/a.jar:/y.jar`, inst, false), true);
  assert.equal(pathMatchesInstance(`${inst}2/minecraft`, inst, false), false);
  assert.equal(pathMatchesInstance(`/backup${inst}/minecraft`, inst, false), false);

  const winInst = "C:\\Users\\Me\\AppData\\Roaming\\PrismLauncher\\instances\\pack";
  assert.equal(pathMatchesInstance(`-Djava.library.path=c:/users/me/appdata/roaming/prismlauncher/instances/pack/natives`, winInst, true), true);
  assert.equal(pathMatchesInstance(`-Djava.library.path=C:\\Users\\Me\\AppData\\Roaming\\PrismLauncher\\instances\\pack2\\natives`, winInst, true), false);
});

test("process matchers handle Linux, AppImages, and macOS space-containing paths", () => {
  assert.equal(isLauncherProcess(["/tmp/.mount_freesm/bin/freesmlauncher"]), true);
  assert.equal(isLauncherProcess(["/home/user/AppImages/freesm_launcher.appimage"]), true);
  assert.equal(isLauncherProcess(["/usr/bin/prismlauncher"]), true);
  assert.equal(isLauncherProcess(["/usr/bin/node", "/home/user/Git_clones/prismlauncher-mcp/dist/index.js"], "node"), false);
  assert.equal(isLauncherProcess(["/usr/lib/jvm/java-17/bin/java", "-jar", "mc.jar"], "java"), false);

  const macLauncher = parsePsLine(" 4321 prismlauncher /Applications/Prism Launcher.app/Contents/MacOS/prismlauncher --dir /Users/u/Library/Application Support/PrismLauncher");
  assert.ok(macLauncher);
  assert.equal(isLauncherCommand(macLauncher.command, macLauncher.comm), true);

  const macJava = parsePsLine(" 5678 java /Users/u/Library/Application Support/FreesmLauncher/java/jdk-21/Contents/Home/bin/java -Djava.library.path=/Users/u/Library/Application Support/FreesmLauncher/instances/pack/natives");
  assert.ok(macJava);
  assert.equal(isJavaCommand(macJava.command, macJava.comm), true);
  assert.equal(isLauncherCommand(macJava.command, macJava.comm), false);
  assert.equal(pathMatchesInstance(macJava.command, "/Users/u/Library/Application Support/FreesmLauncher/instances/pack", false), true);

  // Non-Java process whose args mention <dataDir>/java or /FreesmLauncher must NOT match.
  const macLs = parsePsLine(" 9999 ls ls /Users/u/Library/Application Support/FreesmLauncher/java /Users/u/Library/Application Support/FreesmLauncher/instances/pack");
  assert.ok(macLs);
  assert.equal(isJavaCommand(macLs.command, macLs.comm), false);
  assert.equal(isLauncherCommand(macLs.command, macLs.comm), false);
  // Even without `comm`, a launcher/java path in an argument must not match.
  assert.equal(isLauncherCommand("ls /usr/bin/prismlauncher"), false);
  assert.equal(isJavaCommand("ls /usr/bin/java"), false);
  assert.equal(isLauncherCommand("/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher --dir /x"), true);
});

test("launchInstance rejects cleanly instead of crashing when executable is missing", async (t) => {
  const dataDir = makeTempDir(t, "launch-err-");
  const instDir = path.join(dataDir, "instances", "demo");
  fs.mkdirSync(instDir, { recursive: true });
  await assert.rejects(
    () => launchInstance({ dataDir, readOnly: false, prismExe: "/nonexistent/freesmlauncher-missing-bin" }, "demo"),
    /failed to launch/,
  );
});

test("tailLog handles lines <= 0 and waitForEvent recovers after log truncation", async (t) => {
  const dataDir = makeTempDir(t, "logs-");
  const logsDir = path.join(dataDir, "instances", "demo", "minecraft", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const lp = path.join(logsDir, "latest.log");
  fs.writeFileSync(lp, "old line 1\nold line 2\nold line 3 with lots of padding so initial size is larger\n");

  const cfg = { dataDir, readOnly: true };
  assert.equal(tailLog(cfg, "demo", 0), "");
  assert.equal(tailLog(cfg, "demo", -5), "");
  assert.equal(tailLog(cfg, "demo", 1), "old line 3 with lots of padding so initial size is larger");
  assert.equal(tailLog(cfg, "demo", 2), "old line 2\nold line 3 with lots of padding so initial size is larger");

  // Simulate Minecraft rotating/truncating latest.log to a smaller size on relaunch.
  setTimeout(() => {
    fs.writeFileSync(lp, "[main/INFO]: Setting user: Player\n");
  }, 150);
  const res = await waitForEvent(cfg, "demo", "Setting user", 3000);
  assert.equal(res.matched, true);
  assert.match(res.line ?? "", /Setting user: Player/);

  // Simulate Log4j unlink + recreate (new inode, larger than old file).
  setTimeout(() => {
    fs.unlinkSync(lp);
    fs.writeFileSync(lp, "[main/INFO]: Lots of startup log lines...\n[main/INFO]: Backend library: LWJGL\n");
  }, 150);
  const res2 = await waitForEvent(cfg, "demo", "Backend library", 3000);
  assert.equal(res2.matched, true);
  assert.match(res2.line ?? "", /Backend library: LWJGL/);
});

test("java version parsing, pathsMatch symlinks, resolveProbeBinary, and Minecraft Java requirements", (t) => {
  const p8 = parseJavaVersionOutput('openjdk version "1.8.0_514" 2026-01-01\nOpenJDK Runtime Environment (build 1.8.0_514-b01)\nOpenJDK 64-Bit Server VM\n');
  assert.equal(p8.version, "1.8.0_514");
  assert.equal(p8.arch, "64");
  assert.equal(javaMajor(p8.version), 8);

  const p25 = parseJavaVersionOutput('openjdk version "25.0.4" 2026-07-21\nOpenJDK Runtime Environment (build 25.0.4+7)\nOpenJDK 64-Bit Server VM\n');
  assert.equal(javaMajor(p25.version), 25);

  assert.equal(requiredJavaMajor("0.30c"), 8);
  assert.equal(requiredJavaMajor("b1.7.3"), 8);
  assert.equal(requiredJavaMajor("1.12.2"), 8);
  assert.equal(requiredJavaMajor("1.17"), 16);
  assert.equal(requiredJavaMajor("1.17.1"), 16);
  assert.equal(requiredJavaMajor("1.20.4"), 17);
  assert.equal(requiredJavaMajor("1.20.5"), 21);
  assert.equal(requiredJavaMajor("1.21.4"), 21);
  assert.equal(requiredJavaMajor("26.1"), 25);
  assert.equal(requiredJavaMajor("21w19a"), 16);
  assert.equal(requiredJavaMajor("21w37a"), 17);
  assert.equal(requiredJavaMajor("24w14a"), 21);
  assert.equal(requiredJavaMajor("26w01a"), 25);

  // Symlink equivalence via pathsMatch
  const dir = makeTempDir(t, "java-link-");
  const realBin = path.join(dir, "real-java");
  const symBin = path.join(dir, "sym-java");
  fs.writeFileSync(realBin, "");
  fs.symlinkSync(realBin, symBin);
  assert.equal(pathsMatch(realBin, symBin), true);
  assert.equal(resolveProbeBinary("/usr/bin/java", "linux"), "/usr/bin/java");
  assert.equal(
    resolveProbeBinary("C:\\Program Files\\Java\\jdk-21\\bin\\javaw.exe", "win32", (p) => p.endsWith("java.exe")),
    "C:\\Program Files\\Java\\jdk-21\\bin\\java.exe",
  );
  assert.equal(
    resolveProbeBinary("C:\\Program Files\\Java\\jdk-21\\bin\\javaw.exe", "win32", () => false),
    "C:\\Program Files\\Java\\jdk-21\\bin\\javaw.exe",
  );
});

test("iniSection merges legacy unsectioned keys and setOption preserves clean newlines & rejects invalid keys", (t) => {
  const dataDir = makeTempDir(t, "legacy-cfg-");
  const instDir = path.join(dataDir, "instances", "legacy");
  fs.mkdirSync(path.join(instDir, "minecraft"), { recursive: true });
  fs.writeFileSync(path.join(instDir, "instance.cfg"), "name=LegacyPack\nMaxMemAlloc=4096\n[General]\nMaxMemAlloc=8192\n");
  const inst = getInstance({ dataDir, readOnly: false }, "legacy");
  assert.equal(inst.settings.name, "LegacyPack");
  assert.equal(inst.settings.MaxMemAlloc, "8192");

  const cfg = { dataDir, readOnly: false };
  fs.writeFileSync(path.join(instDir, "minecraft", "options.txt"), "fov:0.5\n");
  setOption(cfg, "legacy", "gamma", "1.0");
  assert.equal(fs.readFileSync(path.join(instDir, "minecraft", "options.txt"), "utf8"), "fov:0.5\ngamma:1.0\n");
  assert.throws(() => setOption(cfg, "legacy", "bad:key", "1"));
  assert.throws(() => setOption(cfg, "legacy", "ok", "bad\nval"));
  assert.deepEqual(iniSection(parseIni("a=1\n[General]\nb=2\n"), "General"), { a: "1", b: "2" });
});

test("listInstances ignores internal folders & corrupt timestamps; cloneInstance dereferences symlinked source", (t) => {
  const dataDir = makeTempDir(t, "inst-edge-");
  const extDir = makeTempDir(t, "inst-ext-");
  fs.mkdirSync(path.join(dataDir, "instances", "_LAUNCHER_TEMP"), { recursive: true });

  // External symlinked instance
  fs.writeFileSync(path.join(extDir, "instance.cfg"), "[General]\nname=Original\nlastLaunchTime=not-a-number\n");
  fs.writeFileSync(path.join(extDir, "mmc-pack.json"), JSON.stringify({ formatVersion: 1, components: [{ uid: "net.minecraft", version: "1.21.1" }] }));
  fs.symlinkSync(extDir, path.join(dataDir, "instances", "Original"));

  const cfg = { dataDir, readOnly: false };
  const listed = listInstances(cfg);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "Original");
  assert.equal(listed[0].lastLaunch, undefined);

  // Clone the symlinked instance and verify original instance.cfg is untouched.
  cloneInstance(cfg, "Original", "Cloned");
  assert.match(fs.readFileSync(path.join(extDir, "instance.cfg"), "utf8"), /name=Original/);
  const listedAfter = listInstances(cfg);
  assert.equal(listedAfter.length, 2);
  const clonedEntry = listedAfter.find((i) => i.id === "Cloned");
  assert.equal(clonedEntry?.lastLaunch, undefined); // "0" must not render as 1970-01-01
});

test("exportModpack builds a valid .mrpack with .minecraft fallback, dedupe, and exclusions", (t) => {
  const dataDir = makeTempDir(t, "mrpack-export-");
  const instDir = path.join(dataDir, "instances", "demo");
  const mcDir = path.join(instDir, ".minecraft");
  fs.mkdirSync(path.join(mcDir, "mods", ".index"), { recursive: true });
  fs.mkdirSync(path.join(mcDir, "config"), { recursive: true });
  fs.mkdirSync(path.join(mcDir, "logs"), { recursive: true });

  fs.writeFileSync(path.join(instDir, "instance.cfg"), "[General]\nname=Demo Pack\nInstanceType=OneSix\n");
  fs.writeFileSync(
    path.join(instDir, "mmc-pack.json"),
    JSON.stringify({
      formatVersion: 1,
      components: [
        { uid: "net.minecraft", version: "1.21.1" },
        { uid: "net.fabricmc.fabric-loader", version: "0.16.10" },
      ],
    }),
  );
  fs.writeFileSync(path.join(mcDir, "mods", "sodium.jar"), Buffer.from("fake-jar-bytes"));
  fs.writeFileSync(path.join(mcDir, "mods", "disabled-mod.jar.disabled"), Buffer.from("disabled-bytes"));
  fs.writeFileSync(path.join(mcDir, "mods", "cf-mod.jar"), Buffer.from("cf-bytes"));
  fs.writeFileSync(
    path.join(mcDir, "mods", ".index", "sodium.pw.toml"),
    "name = 'sodium'\nfilename = 'sodium.jar'\n\n[download]\nurl = 'https://cdn.modrinth.com/data/AANobbMI/versions/1/sodium.jar'\n",
  );
  // Cyclic symlink inside config must not overflow the stack.
  fs.symlinkSync(mcDir, path.join(mcDir, "config", "loop"));
  // Duplicate .pw.toml pointing to the same jar must not duplicate the entry in modrinth.index.json
  fs.writeFileSync(
    path.join(mcDir, "mods", ".index", "sodium-dup.pw.toml"),
    'name = "sodium"\nfilename = "sodium.jar"\n\n[download]\nurl = "https://cdn.modrinth.com/data/AANobbMI/versions/1/sodium.jar"\n',
  );
  // CurseForge .pw.toml must NOT be treated as a Modrinth CDN download
  fs.writeFileSync(
    path.join(mcDir, "mods", ".index", "cf-mod.pw.toml"),
    'name = "cf-mod"\nfilename = "cf-mod.jar"\n\n[download]\nurl = "https://edge.forgecdn.net/files/1/cf-mod.jar"\n',
  );
  fs.writeFileSync(path.join(mcDir, "config", "sodium.json"), '{"quality":"high"}');
  fs.writeFileSync(path.join(mcDir, "logs", "latest.log"), "should be skipped");

  const res = exportModpack({ dataDir, readOnly: false }, "demo", { version: "0.1.0" });
  assert.equal(res.indexedMods, 1);
  assert.equal(res.overrideCount, 3); // config/sodium.json + mods/disabled-mod.jar.disabled + mods/cf-mod.jar
  const zip = new AdmZip(res.output);
  const idx = JSON.parse(zip.getEntry("modrinth.index.json").getData().toString("utf8"));
  assert.equal(idx.dependencies.minecraft, "1.21.1");
  assert.equal(idx.dependencies["fabric-loader"], "0.16.10");
  assert.equal(idx.files.length, 1);
  assert.equal(idx.files[0].path, "mods/sodium.jar");
  assert.ok(idx.files[0].hashes.sha1 && idx.files[0].hashes.sha512);
  assert.ok(zip.getEntry("overrides/config/sodium.json"));
  assert.ok(zip.getEntry("overrides/mods/cf-mod.jar"));
  assert.ok(zip.getEntry("overrides/mods/disabled-mod.jar.disabled"));
  assert.equal(zip.getEntry("overrides/mods/sodium.jar"), null);
  assert.equal(zip.getEntry("overrides/logs/latest.log"), null);
});

test("backupFiles preserves distinct snapshots when called rapidly within the same millisecond", (t) => {
  const dataDir = makeTempDir(t, "backup-race-");
  const target = path.join(dataDir, "freesmlauncher.cfg");
  const cfg = { dataDir, readOnly: false };

  fs.writeFileSync(target, "v0\n");
  const b1 = backupFiles(cfg, [target]);
  fs.writeFileSync(target, "v1\n");
  const b2 = backupFiles(cfg, [target]);
  fs.writeFileSync(target, "v2\n");
  const b3 = backupFiles(cfg, [target]);

  assert.notEqual(b1, b2);
  assert.notEqual(b2, b3);
  assert.equal(fs.readFileSync(path.join(b1, "freesmlauncher.cfg"), "utf8"), "v0\n");
  assert.equal(fs.readFileSync(path.join(b2, "freesmlauncher.cfg"), "utf8"), "v1\n");
  assert.equal(fs.readFileSync(path.join(b3, "freesmlauncher.cfg"), "utf8"), "v2\n");
});

test("parsePackwizToml handles BOM, escapes, inline comments, multiline Prism arrays, and stale index cleanup", (t) => {
  const toml = [
    '\uFEFFname = "My \\"Quoted\\" Mod" # inline comment',
    "filename = 'mod-1.0.jar' # literal string comment",
    "side = 'both'",
    "x-prismlauncher-mc-versions = [",
    "  '1.21.1',",
    "  '1.21.4'",
    "]",
    "[download]",
    "url = 'https://cdn.modrinth.com/data/TestId/versions/1/mod-1.0.jar'",
    "[update.modrinth]",
    "mod-id = 'TestId' # id",
    "version = 'ver1'",
  ].join("\n");
  const parsed = parsePackwizToml(toml);
  assert.equal(parsed.name, 'My "Quoted" Mod');
  assert.equal(parsed.filename, "mod-1.0.jar");
  assert.equal(parsed.downloadUrl, "https://cdn.modrinth.com/data/TestId/versions/1/mod-1.0.jar");
  assert.deepEqual(parsed.modrinth, { modId: "TestId", version: "ver1" });

  const modsDir = makeTempDir(t, "stale-idx-");
  fs.mkdirSync(path.join(modsDir, ".index"), { recursive: true });
  fs.writeFileSync(path.join(modsDir, ".index", "old-slug.pw.toml"), "filename = 'mod-1.0.jar'\n");
  fs.writeFileSync(path.join(modsDir, ".index", "new-slug.pw.toml"), "filename = 'mod-1.0.jar'\n");
  const removed = removeIndexEntriesForFile(modsDir, "mod-1.0.jar", "new-slug.pw.toml");
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(path.join(modsDir, ".index", "old-slug.pw.toml")), false);
  assert.equal(fs.existsSync(path.join(modsDir, ".index", "new-slug.pw.toml")), true);

  fs.writeFileSync(path.join(modsDir, "disabled.jar.disabled"), "");
  assert.deepEqual(resolveModFileOnDisk(modsDir, "disabled.jar"), { file: "disabled.jar.disabled", disabled: true });
  assert.equal(resolveModFileOnDisk(modsDir, "missing.jar"), undefined);
  assert.equal(resolveModFileOnDisk(modsDir, "../escape.jar"), undefined);
});

test("updateMod backs up overwritten disabled jar with same filename and removes stale index", async (t) => {
  const dataDir = makeTempDir(t, "mr-upd-disabled-");
  const instDir = path.join(dataDir, "instances", "pack");
  const modsDir = path.join(instDir, "minecraft", "mods");
  fs.mkdirSync(path.join(modsDir, ".index"), { recursive: true });
  fs.writeFileSync(path.join(instDir, "instance.cfg"), "[General]\nname=pack\n");
  fs.writeFileSync(
    path.join(instDir, "mmc-pack.json"),
    JSON.stringify({
      formatVersion: 1,
      components: [
        { uid: "net.minecraft", version: "1.21.1" },
        { uid: "net.fabricmc.fabric-loader", version: "0.16.10" },
      ],
    }),
  );

  const oldBytes = Buffer.from("old-jar-v1");
  const newBytes = Buffer.from("new-jar-v2");
  const { sha1 } = await import("../dist/fs-utils.js");
  const oldHash = sha1(oldBytes);
  const newHash = sha1(newBytes);

  fs.writeFileSync(path.join(modsDir, "foo.jar.disabled"), oldBytes);
  fs.writeFileSync(path.join(modsDir, ".index", "legacy-gui-name.pw.toml"), "filename = 'foo.jar'\n");

  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.endsWith("/version_files")) {
      return new Response(JSON.stringify({ [oldHash]: { project_id: "proj1", id: "v1", version_number: "1.0", date_published: "2026-01-01T00:00:00Z" } }), { status: 200 });
    }
    if (s.endsWith("/project/proj1/version")) {
      return new Response(
        JSON.stringify([
          {
            id: "v2",
            project_id: "proj1",
            name: "2.0",
            version_number: "2.0",
            version_type: "release",
            game_versions: ["1.21.1"],
            loaders: ["fabric"],
            date_published: "2026-02-01T00:00:00Z",
            files: [{ url: "https://cdn.modrinth.com/foo.jar", filename: "foo.jar", primary: true, hashes: { sha1: newHash, sha512: "" } }],
            dependencies: [],
          },
        ]),
        { status: 200 },
      );
    }
    if (s.endsWith("/project/proj1")) {
      return new Response(JSON.stringify({ id: "proj1", slug: "foo", title: "Foo" }), { status: 200 });
    }
    if (s === "https://cdn.modrinth.com/foo.jar") {
      return new Response(newBytes, { status: 200 });
    }
    throw new Error(`unexpected fetch: ${s}`);
  };

  const res = await updateMod({ dataDir, readOnly: false }, "pack", "foo.jar.disabled");
  assert.equal(res.updated, true);
  assert.equal(res.newFile, "foo.jar.disabled");
  assert.deepEqual(fs.readFileSync(path.join(modsDir, "foo.jar.disabled")), newBytes);
  assert.equal(fs.existsSync(path.join(modsDir, "foo.jar")), false);
  // Stale GUI index was removed; new slug index exists.
  assert.equal(fs.existsSync(path.join(modsDir, ".index", "legacy-gui-name.pw.toml")), false);
  assert.equal(fs.existsSync(path.join(modsDir, ".index", "foo.pw.toml")), true);
  // Old jar bytes must be preserved in backups/.
  const backupsDir = path.join(dataDir, "prismlauncher-mcp", "backups");
  const backupStamps = fs.readdirSync(backupsDir);
  assert.ok(backupStamps.length >= 1);
  const backedUp = path.join(backupsDir, backupStamps[0], "instances", "pack", "minecraft", "mods", "foo.jar.disabled");
  assert.deepEqual(fs.readFileSync(backedUp), oldBytes);
});

test("importModpackCf installs only manifest-pinned files (no unpinned dep duplicates), and updateModCf handles blocked/disabled/stale indexes", async (t) => {
  const dataDir = makeTempDir(t, "cf-workflow-");
  fs.writeFileSync(path.join(dataDir, "freesmlauncher.cfg"), "[General]\nFlameKeyOverride=test-key\n");

  const { sha1 } = await import("../dist/fs-utils.js");
  const modABytes = Buffer.from("mod-a-pinned");
  const modBBytes = Buffer.from("mod-b-pinned");
  const modBNewBytes = Buffer.from("mod-b-v2");

  // Build a CurseForge manifest.json zip where Mod A depends on Mod B, and both are pinned in manifest.files.
  const zipPath = path.join(dataDir, "pack.zip");
  const packZip = new AdmZip();
  packZip.addFile(
    "manifest.json",
    Buffer.from(
      JSON.stringify({
        minecraft: { version: "1.20.1", modLoaders: [{ id: "forge-47.4.28", primary: true }] },
        name: "CFPack",
        version: "1.0",
        files: [
          { projectID: 10, fileID: 100, required: true },
          { projectID: 20, fileID: 200, required: true },
        ],
      }),
      "utf8",
    ),
  );
  packZip.writeZip(zipPath);

  let fetchedLatestDepFiles = false;
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  let mode = "import";
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes("meta.prismlauncher.org/v1/net.minecraft/index.json")) {
      return new Response(JSON.stringify({ formatVersion: 1, name: "Minecraft", uid: "net.minecraft", versions: [{ version: "1.20.1", requires: [{ uid: "org.lwjgl3", suggests: "3.3.1" }] }] }), { status: 200 });
    }
    if (s.includes("meta.prismlauncher.org/v1/net.minecraftforge/index.json")) {
      return new Response(JSON.stringify({ formatVersion: 1, name: "Forge", uid: "net.minecraftforge", versions: [{ version: "47.4.28", recommended: true, requires: [{ uid: "net.minecraft", equals: "1.20.1" }] }] }), { status: 200 });
    }
    if (s.endsWith("/v1/mods/10")) {
      return new Response(JSON.stringify({ data: { id: 10, name: "ModA", slug: "mod-a", summary: "", downloadCount: 1 } }), { status: 200 });
    }
    if (s.endsWith("/v1/mods/20")) {
      return new Response(JSON.stringify({ data: { id: 20, name: "ModB", slug: "mod-b", summary: "", downloadCount: 1 } }), { status: 200 });
    }
    if (s.endsWith("/v1/mods/10/files/100")) {
      return new Response(
        JSON.stringify({
          data: {
            id: 100,
            modId: 10,
            displayName: "ModA 1.0",
            fileName: "mod-a-1.0.jar",
            releaseType: 1,
            fileDate: "2026-01-01T00:00:00Z",
            gameVersions: ["1.20.1", "Forge"],
            downloadUrl: "https://edge.forgecdn.net/mod-a-1.0.jar",
            isAvailable: true,
            hashes: [{ algo: 1, value: sha1(modABytes) }],
            dependencies: [{ modId: 20, relationType: 3 }], // required dep on ModB
          },
        }),
        { status: 200 },
      );
    }
    if (s.endsWith("/v1/mods/20/files/200")) {
      return new Response(
        JSON.stringify({
          data: {
            id: 200,
            modId: 20,
            displayName: "ModB 1.0",
            fileName: "mod-b-1.0.jar",
            releaseType: 1,
            fileDate: "2026-01-01T00:00:00Z",
            gameVersions: ["1.20.1", "Forge"],
            downloadUrl: "https://edge.forgecdn.net/mod-b-1.0.jar",
            isAvailable: true,
            hashes: [{ algo: 1, value: sha1(modBBytes) }],
            dependencies: [],
          },
        }),
        { status: 200 },
      );
    }
    if (s.includes("/v1/mods/10/files?")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 100,
              modId: 10,
              displayName: "ModA 1.0",
              fileName: "mod-a-1.0.jar",
              releaseType: 1,
              fileDate: "2026-01-01T00:00:00Z",
              gameVersions: ["1.20.1", "Forge"],
              downloadUrl: "https://edge.forgecdn.net/mod-a-1.0.jar",
              isAvailable: true,
              hashes: [{ algo: 1, value: sha1(modABytes) }],
              dependencies: [],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (s.includes("/v1/mods/20/files?")) {
      if (mode === "import") fetchedLatestDepFiles = true;
      const file201 =
        mode === "blocked"
          ? {
              id: 201,
              modId: 20,
              displayName: "ModB 2.0",
              fileName: "mod-b-2.0.jar",
              releaseType: 1,
              fileDate: "2026-03-01T00:00:00Z",
              gameVersions: ["1.20.1", "Forge"],
              downloadUrl: null,
              isAvailable: false,
              hashes: [{ algo: 1, value: sha1(modBNewBytes) }],
              dependencies: [],
            }
          : {
              id: 201,
              modId: 20,
              displayName: "ModB 2.0",
              fileName: "mod-b-2.0.jar",
              releaseType: 1,
              fileDate: "2026-03-01T00:00:00Z",
              gameVersions: ["1.20.1", "Forge"],
              downloadUrl: "https://edge.forgecdn.net/mod-b-2.0.jar",
              isAvailable: true,
              hashes: [{ algo: 1, value: sha1(modBNewBytes) }],
              dependencies: [],
            };
      return new Response(JSON.stringify({ data: [file201] }), { status: 200 });
    }
    if (s.endsWith("/v1/mods/20/files/201")) {
      const blocked = mode === "blocked";
      return new Response(
        JSON.stringify({
          data: {
            id: 201,
            modId: 20,
            displayName: "ModB 2.0",
            fileName: "mod-b-2.0.jar",
            releaseType: 1,
            fileDate: "2026-03-01T00:00:00Z",
            gameVersions: ["1.20.1", "Forge"],
            downloadUrl: blocked ? null : "https://edge.forgecdn.net/mod-b-2.0.jar",
            isAvailable: !blocked,
            hashes: [{ algo: 1, value: sha1(modBNewBytes) }],
            dependencies: [],
          },
        }),
        { status: 200 },
      );
    }
    if (s === "https://edge.forgecdn.net/mod-a-1.0.jar") return new Response(modABytes, { status: 200 });
    if (s === "https://edge.forgecdn.net/mod-b-1.0.jar") return new Response(modBBytes, { status: 200 });
    if (s === "https://edge.forgecdn.net/mod-b-2.0.jar") return new Response(modBNewBytes, { status: 200 });
    if (s.endsWith("/v1/fingerprints")) return new Response(JSON.stringify({ data: { exactMatches: [] } }), { status: 200 });
    throw new Error(`unexpected fetch: ${s}`);
  };

  const cfg = { dataDir, readOnly: false };
  const imported = await importModpackCf(cfg, zipPath);
  assert.equal(fetchedLatestDepFiles, false);
  assert.equal(imported.installedCount, 2);

  const modsDir = path.join(dataDir, "instances", "CFPack", "minecraft", "mods");
  // Add an orphaned .pw.toml whose jar does not exist; checkModUpdatesCf must ignore it.
  fs.writeFileSync(
    path.join(modsDir, ".index", "orphan.pw.toml"),
    "filename = 'deleted.jar'\n[update.curseforge]\nfile-id = 999\nproject-id = 99\n",
  );
  // Disable mod-b-1.0.jar and test blocked update -> must report updated: false.
  fs.renameSync(path.join(modsDir, "mod-b-1.0.jar"), path.join(modsDir, "mod-b-1.0.jar.disabled"));
  mode = "blocked";
  const blockedRes = await updateModCf(cfg, "CFPack", "mod-b");
  assert.equal(blockedRes.updated, false);
  assert.equal(blockedRes.status, "blocked");
  assert.equal(fs.existsSync(path.join(modsDir, "mod-b-1.0.jar.disabled")), true);

  // Now allow update -> must preserve .disabled state and remove old jar + stale alias index.
  fs.writeFileSync(
    path.join(modsDir, ".index", "stale-alias.pw.toml"),
    "filename = 'mod-b-1.0.jar'\n[update.curseforge]\nfile-id = 200\nproject-id = 20\n",
  );
  mode = "update";
  const updRes = await updateModCf(cfg, "CFPack", "mod-b");
  assert.equal(updRes.updated, true);
  assert.equal(updRes.newFile, "mod-b-2.0.jar.disabled");
  assert.equal(fs.existsSync(path.join(modsDir, "mod-b-2.0.jar.disabled")), true);
  assert.equal(fs.existsSync(path.join(modsDir, "mod-b-2.0.jar")), false);
  assert.equal(fs.existsSync(path.join(modsDir, "mod-b-1.0.jar.disabled")), false);
  assert.equal(fs.existsSync(path.join(modsDir, ".index", "stale-alias.pw.toml")), false);

  // Verify orphan.pw.toml is ignored by checkModUpdatesCf (would throw unexpected fetch on /mods/99/files otherwise).
  const checkRes = await checkModUpdatesCf(cfg, "CFPack");
  assert.equal(checkRes.checked, 2); // only mod-a and mod-b, not orphan
});
