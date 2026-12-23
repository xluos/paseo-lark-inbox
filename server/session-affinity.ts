import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const DEFAULT_AFFINITY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_AFFINITY_RECORDS = 500;
const MAX_TOPICS_PER_PAIR = 3;
const MAX_TOPIC_LEN = 120;

export type SessionAffinitySource = "outbound" | "inquiry_reply" | "routed" | "promoted";

export interface ChatSessionAffinityRecord {
  chatId: string;
  chatName: string;
  agentId: string;
  outboundCount: number;
  replyCount: number;
  routedCount: number;
  promoted: boolean;
  firstInteractionAt: number;
  lastInteractionAt: number;
  lastSource: SessionAffinitySource;
  recentTopics: string[];
}

export interface RecordAffinityInput {
  chatId: string;
  chatName?: string;
  agentId: string;
  source: SessionAffinitySource;
  topic?: string;
  nowMs?: number;
}

export interface ChatAffinitySummaryItem extends ChatSessionAffinityRecord {
  totalInteractions: number;
  ageSec: number;
  isMostRecent: boolean;
  isMostFrequent: boolean;
}

function cleanTopicSnippet(raw?: string): string {
  const cleaned = (raw ?? "")
    .replace(/———\s*AI代[答发]\s*[\u200B\u2060]*$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= MAX_TOPIC_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_TOPIC_LEN)}…`;
}

function mergeRecentTopics(existing: string[], incoming?: string): string[] {
  const snippet = cleanTopicSnippet(incoming);
  if (!snippet) return existing.slice(0, MAX_TOPICS_PER_PAIR);
  const norm = snippet.toLowerCase();
  const deduped = existing.filter((t) => {
    const tNorm = t.toLowerCase();
    return tNorm !== norm && !tNorm.startsWith(norm.slice(0, 32)) && !norm.startsWith(tNorm.slice(0, 32));
  });
  return [snippet, ...deduped].slice(0, MAX_TOPICS_PER_PAIR);
}

export function totalAffinityInteractions(rec: Pick<ChatSessionAffinityRecord, "outboundCount" | "replyCount" | "routedCount" | "promoted">): number {
  return rec.outboundCount + rec.replyCount + rec.routedCount + (rec.promoted ? 1 : 0);
}

export function scoreAffinityRecord(rec: ChatSessionAffinityRecord, nowMs: number): number {
  const ageHours = Math.max(0, (nowMs - rec.lastInteractionAt) / 3_600_000);
  const recencyWeight = 1 / (1 + ageHours / 4);
  const total = totalAffinityInteractions(rec);
  return recencyWeight * 10 + Math.min(total, 12) * 0.45 + (rec.promoted ? 1.5 : 0);
}

export function formatRelativeAgeZh(ageSec: number): string {
  const s = Math.max(0, Math.floor(ageSec));
  if (s < 60) return `${s}秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}小时前`;
  const d = Math.floor(h / 24);
  return `${d}天前`;
}

export function rankChatAffinityRecords(
  records: ChatSessionAffinityRecord[],
  nowMs: number,
  limit = 6,
): ChatAffinitySummaryItem[] {
  if (records.length === 0) return [];

  let mostRecentAgentId = "";
  let maxLastTs = -1;
  let mostFrequentAgentId = "";
  let maxFreq = 0;

  for (const r of records) {
    if (r.lastInteractionAt > maxLastTs) {
      maxLastTs = r.lastInteractionAt;
      mostRecentAgentId = r.agentId;
    }
    const freq = totalAffinityInteractions(r);
    if (freq > maxFreq || (freq === maxFreq && r.lastInteractionAt > (records.find((x) => x.agentId === mostFrequentAgentId)?.lastInteractionAt ?? 0))) {
      maxFreq = freq;
      mostFrequentAgentId = r.agentId;
    }
  }

  return [...records]
    .sort((a, b) => scoreAffinityRecord(b, nowMs) - scoreAffinityRecord(a, nowMs) || b.lastInteractionAt - a.lastInteractionAt)
    .slice(0, limit)
    .map((r) => {
      const total = totalAffinityInteractions(r);
      return {
        ...r,
        totalInteractions: total,
        ageSec: Math.max(0, Math.floor((nowMs - r.lastInteractionAt) / 1000)),
        isMostRecent: r.agentId === mostRecentAgentId,
        isMostFrequent: maxFreq >= 2 && r.agentId === mostFrequentAgentId,
      };
    });
}

export class ChatSessionAffinityStore {
  private records = new Map<string, ChatSessionAffinityRecord>();
  private storePath: string;
  private now: () => number;
  private retentionMs: number;

  constructor(
    storePath: string,
    options: { now?: () => number; retentionMs?: number } = {},
  ) {
    this.storePath = storePath;
    this.now = options.now ?? (() => Date.now());
    this.retentionMs = options.retentionMs ?? DEFAULT_AFFINITY_RETENTION_MS;
    this.load();
  }

  private pairKey(chatId: string, agentId: string): string {
    return `${chatId}::${agentId}`;
  }

  setStorePath(nextPath: string): void {
    if (nextPath === this.storePath) return;
    this.storePath = nextPath;
    this.load();
  }

  private load(): void {
    this.records.clear();
    if (!existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, "utf8")) as {
        records?: ChatSessionAffinityRecord[];
      };
      if (!Array.isArray(parsed.records)) return;
      for (const rec of parsed.records) {
        if (!rec || typeof rec.chatId !== "string" || typeof rec.agentId !== "string") continue;
        const cid = rec.chatId.trim();
        const aid = rec.agentId.trim();
        if (!cid || !aid) continue;
        this.records.set(this.pairKey(cid, aid), {
          chatId: cid,
          chatName: typeof rec.chatName === "string" ? rec.chatName : cid,
          agentId: aid,
          outboundCount: Number(rec.outboundCount) || 0,
          replyCount: Number(rec.replyCount) || 0,
          routedCount: Number(rec.routedCount) || 0,
          promoted: Boolean(rec.promoted),
          firstInteractionAt: Number(rec.firstInteractionAt) || Number(rec.lastInteractionAt) || 0,
          lastInteractionAt: Number(rec.lastInteractionAt) || 0,
          lastSource: rec.lastSource || "outbound",
          recentTopics: Array.isArray(rec.recentTopics)
            ? rec.recentTopics.filter((t): t is string => typeof t === "string" && t.trim().length > 0).slice(0, MAX_TOPICS_PER_PAIR)
            : [],
        });
      }
      if (this.pruneExpired()) {
        this.save();
      }
    } catch {
      this.records.clear();
    }
  }

  private save(): void {
    if (!this.storePath) return;
    try {
      mkdirSync(path.dirname(this.storePath), { recursive: true });
      const ordered = [...this.records.values()]
        .sort((a, b) => b.lastInteractionAt - a.lastInteractionAt)
        .slice(0, MAX_STORED_AFFINITY_RECORDS);
      const tmp = `${this.storePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ records: ordered }, null, 2), "utf8");
      renameSync(tmp, this.storePath);
    } catch (err) {
      console.error("[lark-inbox] failed to save session affinity:", err);
    }
  }

  private pruneExpired(): boolean {
    const cutoff = this.now() - this.retentionMs;
    let changed = false;
    for (const [key, rec] of this.records.entries()) {
      if (rec.lastInteractionAt < cutoff) {
        this.records.delete(key);
        changed = true;
      }
    }
    if (this.records.size > MAX_STORED_AFFINITY_RECORDS) {
      const keep = [...this.records.values()]
        .sort((a, b) => b.lastInteractionAt - a.lastInteractionAt)
        .slice(0, MAX_STORED_AFFINITY_RECORDS);
      this.records.clear();
      for (const rec of keep) {
        this.records.set(this.pairKey(rec.chatId, rec.agentId), rec);
      }
      changed = true;
    }
    return changed;
  }

  recordInteraction(input: RecordAffinityInput): ChatSessionAffinityRecord | null {
    const chatId = input.chatId.trim();
    const agentId = input.agentId.trim();
    if (!chatId || !agentId || agentId === "external-mcp") return null;

    this.pruneExpired();
    const nowMs = input.nowMs ?? this.now();
    const key = this.pairKey(chatId, agentId);
    const prev = this.records.get(key);

    const next: ChatSessionAffinityRecord = prev
      ? {
          ...prev,
          chatName: input.chatName?.trim() || prev.chatName || chatId,
          lastInteractionAt: Math.max(prev.lastInteractionAt, nowMs),
          firstInteractionAt: prev.firstInteractionAt > 0 ? Math.min(prev.firstInteractionAt, nowMs) : nowMs,
          lastSource: input.source,
          recentTopics: mergeRecentTopics(prev.recentTopics, input.topic),
        }
      : {
          chatId,
          chatName: input.chatName?.trim() || chatId,
          agentId,
          outboundCount: 0,
          replyCount: 0,
          routedCount: 0,
          promoted: false,
          firstInteractionAt: nowMs,
          lastInteractionAt: nowMs,
          lastSource: input.source,
          recentTopics: mergeRecentTopics([], input.topic),
        };

    if (input.source === "outbound") next.outboundCount += 1;
    else if (input.source === "inquiry_reply") next.replyCount += 1;
    else if (input.source === "routed") next.routedCount += 1;
    else if (input.source === "promoted") next.promoted = true;

    this.records.set(key, next);
    this.save();
    return next;
  }

  removeAgent(agentId: string): number {
    const aid = agentId.trim();
    if (!aid) return 0;
    let removed = 0;
    for (const [key, rec] of this.records.entries()) {
      if (rec.agentId === aid) {
        this.records.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) this.save();
    return removed;
  }

  listForChat(
    chatId: string,
    options: { maxAgeMs?: number; limit?: number } = {},
  ): ChatAffinitySummaryItem[] {
    const cid = chatId.trim();
    if (!cid) return [];
    this.pruneExpired();
    const nowMs = this.now();
    const maxAgeMs = options.maxAgeMs ?? this.retentionMs;
    const cutoff = nowMs - maxAgeMs;
    const matching: ChatSessionAffinityRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.chatId === cid && rec.lastInteractionAt >= cutoff) {
        matching.push(rec);
      }
    }
    return rankChatAffinityRecords(matching, nowMs, options.limit ?? 6);
  }

  listRecent(maxAgeMs?: number): ChatSessionAffinityRecord[] {
    this.pruneExpired();
    const cutoff = this.now() - (maxAgeMs ?? this.retentionMs);
    const out: ChatSessionAffinityRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.lastInteractionAt >= cutoff) {
        out.push(rec);
      }
    }
    return out.sort((a, b) => b.lastInteractionAt - a.lastInteractionAt);
  }

  hasRecentAffinity(
    chatId: string,
    options: { maxAgeMs?: number; excludeAgentIds?: ReadonlySet<string> } = {},
  ): boolean {
    const cid = chatId.trim();
    if (!cid) return false;
    this.pruneExpired();
    const cutoff = this.now() - (options.maxAgeMs ?? 48 * 60 * 60 * 1000);
    for (const rec of this.records.values()) {
      if (rec.chatId !== cid || rec.lastInteractionAt < cutoff) continue;
      if (options.excludeAgentIds?.has(rec.agentId)) continue;
      return true;
    }
    return false;
  }
}
