import fs from "node:fs";
import path from "node:path";
import { globalCfgPath, type PrismConfig } from "./config.js";
import { isLauncherRunning } from "./game.js";
import { parseIni, stringifyIni, iniGet, iniSection, iniSet } from "./ini.js";
import { audit, backupFiles, requireWritable } from "./safety.js";

export function getSettings(cfg: PrismConfig, section = "General") {
  const p = globalCfgPath(cfg.dataDir);
  if (!fs.existsSync(p)) return {};
  const ini = parseIni(fs.readFileSync(p, "utf8"));
  return iniSection(ini, section);
}

export function getSetting(cfg: PrismConfig, key: string, section = "General") {
  const p = globalCfgPath(cfg.dataDir);
  if (!fs.existsSync(p)) return undefined;
  const ini = parseIni(fs.readFileSync(p, "utf8"));
  return iniGet(ini, section, key);
}

export async function setSetting(cfg: PrismConfig, key: string, value: string, section = "General") {
  requireWritable(cfg);
  const p = globalCfgPath(cfg.dataDir);
  if (!fs.existsSync(p)) {
    throw new Error(`${path.basename(p)} not found in ${cfg.dataDir} (has the launcher run in this data dir yet?)`);
  }
  backupFiles(cfg, [p]);
  const ini = parseIni(fs.readFileSync(p, "utf8"));
  iniSet(ini, section, key, value);
  fs.writeFileSync(p, stringifyIni(ini), "utf8");
  audit(cfg, "set_setting", "global", { key, value, section });
  // Many global keys are read at launcher startup only.
  const running = await isLauncherRunning();
  return { key, value, section, configFile: path.basename(p), requiresPrismRestart: running };
}
