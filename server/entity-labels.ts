import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatType } from "../shared/contracts";

export interface CachedChatMeta {
  chatName: string;
  chatType: ChatType;
  updatedAt: string;
}

export interface CachedSenderMeta {
  name: string;
  p2pChatId?: string;
  updatedAt: string;
}

interface EntityLabelCacheFile {
  chats: Record<string, CachedChatMeta>;
  senders: Record<string, CachedSenderMeta>;
}

const EMPTY_CACHE: EntityLabelCacheFile = { chats: {}, senders: {} };
const NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const negativeLookupAt = new Map<string, number>();

export function readEntityLabelCache(cachePath: string): EntityLabelCacheFile {
  if (!cachePath || !existsSync(cachePath)) {
    return { chats: {}, senders: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<EntityLabelCacheFile>;
    return {
      chats: raw.chats && typeof raw.chats === "object" ? { ...raw.chats } : {},
      senders: raw.senders && typeof raw.senders === "object" ? { ...raw.senders } : {},
    };
  } catch {
    return { chats: {}, senders: {} };
  }
}

function writeEntityLabelCache(cachePath: string, data: EntityLabelCacheFile): void {
  if (!cachePath) return;
  try {
    const dir = path.dirname(cachePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmpPath, cachePath);
  } catch {
    // Non-fatal cache write failure
  }
}

export function upsertCachedChats(
  cachePath: string,
  entries: Array<{ chatId: string; chatName: string; chatType?: ChatType }>,
): void {
  if (!cachePath || entries.length === 0) return;
  const current = readEntityLabelCache(cachePath);
  const now = new Date().toISOString();
  let changed = false;

  for (const entry of entries) {
    const id = entry.chatId.trim();
    const name = entry.chatName.trim();
    if (!id || !name || name === id) continue;
    const prev = current.chats[id];
    const nextType: ChatType =
      entry.chatType && entry.chatType !== "unknown"
        ? entry.chatType
        : prev?.chatType ?? "unknown";
    if (!prev || prev.chatName !== name || prev.chatType !== nextType) {
      current.chats[id] = {
        chatName: name,
        chatType: nextType,
        updatedAt: now,
      };
      changed = true;
    }
    negativeLookupAt.delete(`chat:${id}`);
  }

  if (changed) {
    writeEntityLabelCache(cachePath, current);
  }
}

export function upsertCachedSenders(
  cachePath: string,
  entries: Array<{ senderId: string; name?: string; p2pChatId?: string }>,
): void {
  if (!cachePath || entries.length === 0) return;
  const current = readEntityLabelCache(cachePath);
  const now = new Date().toISOString();
  let changed = false;

  for (const entry of entries) {
    const id = entry.senderId.trim();
    if (!id) continue;
    const prev = current.senders[id];
    const rawName = (entry.name ?? "").trim();
    const name = rawName && rawName !== id ? rawName : prev?.name ?? "";
    const p2pChatId = (entry.p2pChatId ?? "").trim() || prev?.p2pChatId || undefined;
    if (!name && !p2pChatId) continue;

    if (!prev || prev.name !== name || prev.p2pChatId !== p2pChatId) {
      current.senders[id] = {
        name,
        ...(p2pChatId ? { p2pChatId } : {}),
        updatedAt: now,
      };
      changed = true;
    }
    if (name) {
      negativeLookupAt.delete(`sender:${id}`);
    }
  }

  if (changed) {
    writeEntityLabelCache(cachePath, current);
  }
}

export function resolveCachedChatMeta(
  cachePath: string,
  chatId: string,
): { chatName: string; chatType: ChatType } | null {
  const id = chatId.trim();
  if (!id || !cachePath) return null;
  const cache = readEntityLabelCache(cachePath);
  const hit = cache.chats[id];
  if (!hit?.chatName || hit.chatName === id) return null;
  return {
    chatName: hit.chatName,
    chatType: hit.chatType ?? "unknown",
  };
}

export function findCachedP2pChatIdBySenderId(
  cachePath: string,
  senderId: string,
): string | null {
  const id = senderId.trim();
  if (!id || !cachePath) return null;
  const cache = readEntityLabelCache(cachePath);
  const p2p = cache.senders[id]?.p2pChatId?.trim();
  return p2p || null;
}

export function findCachedSendersByNames(
  cachePath: string,
  names: string[],
): Array<{ userId: string; name: string }> {
  if (!cachePath || names.length === 0) return [];
  const wanted = new Set(names.map((n) => n.trim()).filter(Boolean));
  if (wanted.size === 0) return [];
  const cache = readEntityLabelCache(cachePath);
  const out: Array<{ userId: string; name: string }> = [];
  const matchedNames = new Set<string>();
  for (const [uid, meta] of Object.entries(cache.senders)) {
    const name = (meta.name || "").trim();
    if (!name || !wanted.has(name) || matchedNames.has(name) || !/^\d+$/.test(uid)) continue;
    matchedNames.add(name);
    out.push({ userId: uid, name });
  }
  return out;
}

export function searchCachedChats(
  cachePath: string,
  query: string,
  options: { limit?: number; chatTypeFilter?: "all" | "p2p" | "group" } = {},
): Array<{ chatId: string; name: string; chatType: ChatType }> {
  if (!cachePath) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const filter = options.chatTypeFilter ?? "all";
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  const cache = readEntityLabelCache(cachePath);

  const entries = Object.entries(cache.chats)
    .filter(([chatId, meta]) => {
      if (!meta.chatName || meta.chatName === chatId) return false;
      const isGroup = meta.chatType === "group" || meta.chatType === "topic_group";
      if (filter === "group" && !isGroup) return false;
      if (filter === "p2p" && meta.chatType !== "p2p") return false;
      if (!q) return true;
      return (
        meta.chatName.toLowerCase().replace(/\s+/g, " ").includes(q) ||
        chatId.toLowerCase().includes(q)
      );
    })
    .sort((a, b) => (b[1].updatedAt || "").localeCompare(a[1].updatedAt || ""))
    .slice(0, limit);

  return entries.map(([chatId, meta]) => ({
    chatId,
    name: meta.chatName,
    chatType: meta.chatType ?? "unknown",
  }));
}

export function searchCachedSenders(
  cachePath: string,
  query: string,
  limit = 30,
): Array<{ senderId: string; name: string }> {
  if (!cachePath) return [];
  const capped = Math.max(1, Math.min(limit, 100));
  const q = query.trim().toLowerCase();
  const cache = readEntityLabelCache(cachePath);

  return Object.entries(cache.senders)
    .filter(([senderId, meta]) => {
      if (!meta.name || meta.name === senderId) return false;
      if (!q) return true;
      return meta.name.toLowerCase().includes(q) || senderId.toLowerCase().includes(q);
    })
    .sort((a, b) => (b[1].updatedAt || "").localeCompare(a[1].updatedAt || ""))
    .slice(0, capped)
    .map(([senderId, meta]) => ({
      senderId,
      name: meta.name,
    }));
}

export function resolveCachedEntityLabels(
  cachePath: string,
  kind: "chat" | "sender",
  ids: string[],
): Record<string, string> {
  if (!cachePath || ids.length === 0) return {};
  const cache = readEntityLabelCache(cachePath);
  const out: Record<string, string> = {};
  for (const raw of ids) {
    const id = raw.trim();
    if (!id) continue;
    if (kind === "chat") {
      const hit = cache.chats[id];
      if (hit?.chatName && hit.chatName !== id) {
        out[id] = hit.chatName;
      }
    } else {
      const hit = cache.senders[id];
      if (hit?.name && hit.name !== id) {
        out[id] = hit.name;
      }
    }
  }
  return out;
}

export function filterIdsEligibleForOnlineLookup(
  kind: "chat" | "sender",
  ids: string[],
  nowMs = Date.now(),
): string[] {
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!/^\d+$/.test(id)) continue;
    const key = `${kind}:${id}`;
    const lastFailed = negativeLookupAt.get(key);
    if (lastFailed !== undefined && nowMs - lastFailed < NEGATIVE_CACHE_TTL_MS) {
      continue;
    }
    out.push(id);
  }
  return out;
}

export function markOnlineLookupMisses(
  kind: "chat" | "sender",
  ids: string[],
  nowMs = Date.now(),
): void {
  for (const raw of ids) {
    const id = raw.trim();
    if (!id) continue;
    negativeLookupAt.set(`${kind}:${id}`, nowMs);
  }
}

export function clearEntityLabelNegativeCache(): void {
  negativeLookupAt.clear();
}

export { EMPTY_CACHE };
