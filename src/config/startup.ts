import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { objectFrom, textFrom } from "../utils/coerce";
import { resolvePath } from "../utils/path";
import { DEFAULT_PROFILE } from "./profiles";

export type StartupOptions = {
  configPath: string;
  keybind: string | string[];
  profileKeybind: string | string[];
  realtimeKeybind: string | string[];
  locale: string;
  mode: string;
  profile: string;
};

export const DEFAULT_CONFIG_PATH = join(homedir(), ".pi", "agent", "stt.json");

const readJsonIfPresent = (path: string): Record<string, unknown> => {
  if (!path || !existsSync(path)) return {};
  return objectFrom(JSON.parse(readFileSync(path, "utf8")));
};

export const resolveStartupOptions = (): StartupOptions => {
  const envConfigPath = textFrom(process.env.PI_STT_CONFIG);
  const configPath = envConfigPath ? resolvePath(envConfigPath) : existsSync(DEFAULT_CONFIG_PATH) ? DEFAULT_CONFIG_PATH : "";
  const config = readJsonIfPresent(configPath);
  
  // Helper to parse keybind - supports single string or comma-separated array
  const parseKeybind = (envValue: string | undefined, configValue: unknown, defaultValue: string | string[]): string | string[] => {
    if (envValue) {
      // Parse comma-separated from env var
      const keys = envValue.split(",").map(k => k.trim()).filter(k => k.length > 0);
      if (keys.length === 0) return defaultValue;
      return keys.length === 1 ? keys[0]! : keys;
    }
    if (configValue !== undefined) {
      if (Array.isArray(configValue)) {
        const keys: string[] = [];
        for (const k of configValue) {
          const key = textFrom(k);
          if (key && key.length > 0) keys.push(key);
        }
        if (keys.length === 0) return defaultValue;
        return keys.length === 1 ? keys[0]! : keys;
      }
      const key = textFrom(configValue);
      if (key && key.length > 0) return key;
    }
    return defaultValue;
  };

  const keybind = parseKeybind(process.env.PI_STT_KEYBIND, config.keybind, "ctrl+r");
  const locale = textFrom(process.env.PI_STT_LOCALE, textFrom(config.locale, "en"));
  const mode = textFrom(process.env.PI_STT_MODE, textFrom(config.mode, "default"));
  const profileKeybind = parseKeybind(process.env.PI_STT_PROFILE_KEYBIND, config.profileKeybind, "alt+r");
  const profile = textFrom(process.env.PI_STT_PROFILE, textFrom(config.profile, DEFAULT_PROFILE));
  const realtimeKeybind = parseKeybind(
    process.env.PI_STT_REALTIME_KEYBIND,
    objectFrom(config.realtime).keybind,
    "ctrl+shift+r"
  );

  return { configPath, keybind, profileKeybind, realtimeKeybind, locale, mode, profile };
};
