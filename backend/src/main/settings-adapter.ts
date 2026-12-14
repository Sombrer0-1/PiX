/** Local Pi configuration and credential checks. Secrets never leave the adapter on readback. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createSettingsService } from "../service/settings.js";
import type { SettingsApi } from "../service/ports.js";
import { OperationFault as WebFault } from "../shared/fault.js";
import type { SessionBridge } from "./session-bridge.js";
import type { SettingsStore } from "./settings-store.js";

function readAuthDocument(): Record<string, unknown> {
  const path = join(getAgentDir(), "auth.json");
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new WebFault("STORAGE", "密钥文件无法读取，已停止写入");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof WebFault) throw error;
    throw new WebFault("STORAGE", "密钥文件无法读取，已停止写入");
  }
}

function storedKey(provider: string): string | undefined {
  const entry = readAuthDocument()[provider];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const key = (entry as Record<string, unknown>).key;
  return typeof key === "string" ? key : undefined;
}

export function createSettingsApi(bridge: SessionBridge, store: SettingsStore): SettingsApi {
  return createSettingsService(bridge, {
    readDefaults: () => store.readWebGui(),
    saveDefaults(changes) {
      store.mergeWebPreferences(changes);
      bridge.updateGuiSettings(store.webDefaults());
    },
    verifyKey: (provider, expected) => storedKey(provider) === expected,
  });
}
