import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Per-user FILE_COMMON bridge dirs (control.json can live here, not just MQL5/Files). */
export function commonBridgeDirs(prefix: string): string[] {
  const users = join(prefix, "drive_c", "users");
  if (!existsSync(users)) return [];
  try {
    return readdirSync(users).map((name) =>
      join(
        users,
        name,
        "AppData",
        "Roaming",
        "MetaQuotes",
        "Terminal",
        "Common",
        "Files",
        "mt5_arch"
      )
    );
  } catch {
    return [];
  }
}

export function controlPresentInDirs(dirs: string[]): boolean {
  return dirs.some((dir) => existsSync(join(dir, "control.json")));
}
