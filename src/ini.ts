// Minimal Qt-style INI reader/writer (Prism/Freesm instance.cfg / global cfg).
// Launchers write plain [Section] + key=value files; values may contain escaped
// sequences (\n, \\, etc.) only rarely in the keys we touch, so we keep the
// parser deliberately small and preserve unknown keys per section.

export type IniData = Map<string, Map<string, string>>;

export function parseIni(text: string): IniData {
  const data: IniData = new Map();
  let section = "";
  data.set(section, new Map());
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const sec = line.match(/^\[(.*)\]$/);
    if (sec) {
      section = sec[1];
      if (!data.has(section)) data.set(section, new Map());
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    data.get(section)!.set(key, value);
  }
  return data;
}

export function stringifyIni(data: IniData): string {
  const out: string[] = [];
  for (const [section, entries] of data) {
    if (!section && entries.size === 0) continue;
    if (section) out.push(`[${section}]`);
    for (const [k, v] of entries) out.push(`${k}=${v}`);
    out.push("");
  }
  return out.join("\n");
}

export function iniGet(data: IniData, section: string, key: string): string | undefined {
  const hit = data.get(section)?.get(key);
  if (hit !== undefined) return hit;
  // Legacy MultiMC instance.cfg files may omit the [General] header.
  if (section === "General") return data.get("")?.get(key);
  return undefined;
}

export function iniSection(data: IniData, section: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (section === "General") {
    for (const [k, v] of data.get("") ?? []) out[k] = v;
  }
  for (const [k, v] of data.get(section) ?? []) out[k] = v;
  return out;
}

export function iniSet(data: IniData, section: string, key: string, value: string): void {
  if (!key.trim() || /[\r\n]/.test(section) || /[\r\n=]/.test(key) || /[\r\n]/.test(value)) {
    throw new Error("INI key must be non-empty without '=' or newlines, and section/value must not contain newlines");
  }
  if (!data.has(section)) data.set(section, new Map());
  data.get(section)!.set(key, value);
}
