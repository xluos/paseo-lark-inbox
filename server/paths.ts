import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { LarkInboxSettings } from "../shared/contracts";

export interface ResolvedPaths {
  larkxDir: string;
  larkxHome: string;
  larkBin: string;
  pythonBin: string;
  dbPath: string;
  credentialsPath: string;
  listenerLockPath: string;
  cursorPath: string;
  statePath: string;
  botCachePath: string;
  chatAgentsPath: string;
  chatSessionsDir: string;
  inquiriesPath: string;
  sessionAffinityPath: string;
  autoAllowGroupsPath: string;
  entityLabelsPath: string;
  mediaCacheDir: string;
  routerUsagePath: string;
  paseoBin: string;
}

export function expandHome(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return path.join(homedir(), trimmed.slice(2));
  return trimmed;
}

export function parseCsvList(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function resolvePaths(settings: LarkInboxSettings): ResolvedPaths {
  const home = homedir();
  const larkxDir =
    expandHome(settings.larkxDir) ||
    [
      path.join(home, ".local", "share", "larkagentx"),
      path.join(home, "project", "LarkAgentX"),
      path.join(home, "LarkAgentX"),
    ].find((candidate) => existsSync(candidate)) ||
    path.join(home, ".local", "share", "larkagentx");

  const larkxHome =
    expandHome(settings.larkxHome) ||
    (process.env.LARKX_HOME ? expandHome(process.env.LARKX_HOME) : "") ||
    path.join(home, ".larkx");

  const larkBin = path.join(larkxDir, ".venv", "bin", "lark");
  const pythonBin = path.join(larkxDir, ".venv", "bin", "python");

  const paseoCandidates = [
    path.join(home, ".local", "bin", "paseo"),
    "/usr/local/bin/paseo",
    "/opt/homebrew/bin/paseo",
  ];
  const paseoBin = paseoCandidates.find((p) => existsSync(p)) ?? "paseo";

  return {
    larkxDir,
    larkxHome,
    larkBin,
    pythonBin,
    dbPath: path.join(larkxHome, "messages.db"),
    credentialsPath: path.join(larkxHome, "credentials.json"),
    listenerLockPath: path.join(larkxHome, "listener.lock"),
    cursorPath: path.join(larkxHome, "paseo_bridge_cursor.json"),
    statePath: path.join(larkxHome, "paseo_lark_inbox_state.json"),
    botCachePath: path.join(larkxHome, "paseo_bot_cache.json"),
    chatAgentsPath: path.join(larkxHome, "paseo_chat_agents.json"),
    chatSessionsDir: path.join(larkxHome, "paseo_chat_sessions"),
    inquiriesPath: path.join(larkxHome, "paseo_outbound_inquiries.json"),
    sessionAffinityPath: path.join(larkxHome, "paseo_session_affinity.json"),
    autoAllowGroupsPath: path.join(larkxHome, "paseo_auto_allow_groups.json"),
    entityLabelsPath: path.join(larkxHome, "paseo_entity_labels.json"),
    mediaCacheDir: path.join(larkxHome, "paseo_media_cache"),
    routerUsagePath: path.join(larkxHome, "paseo_router_usage.jsonl"),
    paseoBin,
  };
}

export interface LocalAccountInfo {
  authenticated: boolean;
  userId: string;
  accountName: string;
  region: string;
  names: string[];
}

export function readLocalAccountInfo(paths: ResolvedPaths, fallbackRegion: string): LocalAccountInfo {
  const names = new Set<string>();
  let userId = "";
  let accountName = "";
  let region = fallbackRegion;
  let authenticated = false;

  if (existsSync(paths.credentialsPath)) {
    try {
      const raw = JSON.parse(readFileSync(paths.credentialsPath, "utf8")) as Record<string, unknown>;
      const cookies = raw.cookies;
      if (cookies && typeof cookies === "object" && Object.keys(cookies as Record<string, unknown>).length > 0) {
        authenticated = true;
      }
      if (typeof raw.user_id === "string" || typeof raw.user_id === "number") {
        userId = String(raw.user_id);
      }
      if (typeof raw.region === "string" && raw.region.trim()) {
        region = raw.region.trim();
      }
      if (typeof raw.name === "string" && raw.name.trim() && raw.name.trim() !== "我") {
        accountName = raw.name.trim();
        names.add(accountName);
      }
      const profile = raw.profile;
      if (profile && typeof profile === "object") {
        const pname = (profile as Record<string, unknown>).name;
        if (typeof pname === "string" && pname.trim() && pname.trim() !== "我") {
          if (!accountName) accountName = pname.trim();
          names.add(pname.trim());
        }
      }
    } catch {
      // Ignore corrupt or partially written credentials
    }
  }

  const metaPath = path.join(paths.larkxHome, "meta.json");
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      for (const candidate of [
        meta.name,
        (meta.profile as Record<string, unknown> | undefined)?.name,
      ]) {
        if (typeof candidate === "string" && candidate.trim() && candidate.trim() !== "我") {
          if (!accountName) accountName = candidate.trim();
          names.add(candidate.trim());
        }
      }
    } catch {
      // Ignore metadata read errors
    }
  }

  return {
    authenticated,
    userId,
    accountName,
    region,
    names: [...names],
  };
}
