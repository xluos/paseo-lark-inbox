import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatType } from "../shared/contracts";
import type { RawLarkMessage } from "./sqlite-reader";

export const DEFAULT_INQUIRY_TTL_MS = 48 * 60 * 60 * 1000;
export const FOLLOW_UP_MS = 15 * 60 * 1000;
const P2P_ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const GROUP_ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const GROUP_TOPIC_MATCH_WINDOW_MS = 60 * 60 * 1000;
const MAX_STORED_INQUIRIES = 100;

export interface OutboundInquiry {
  id: string;
  originAgentId: string;
  chatId: string;
  chatName: string;
  chatType: ChatType;
  anchor: string;
  sentMsgId: string;
  sentMsgIds?: string[];
  questionText: string;
  topicText?: string;
  targetUserIds?: string[];
  targetNames?: string[];
  draftId?: string;
  strictReplyMatch?: boolean;
  createdAt: number;
  expiresAt: number;
  replyCount: number;
  repliedAt?: number;
  previousQuotes?: Array<{ sentMsgId: string; anchor: string; expiresAt: number }>;
}

function retainQuotes(current: OutboundInquiry, previous: OutboundInquiry, now: number): void {
  const prevMsgIds = [
    ...(previous.sentMsgId ? [previous.sentMsgId] : []),
    ...(previous.sentMsgIds ?? []),
  ].filter(Boolean);
  const uniquePrevMsgIds = [...new Set(prevMsgIds)];
  const prevQuoteEntries =
    uniquePrevMsgIds.length > 0
      ? uniquePrevMsgIds.map((id) => ({
          sentMsgId: id,
          anchor: previous.anchor,
          expiresAt: previous.expiresAt,
        }))
      : previous.anchor
        ? [{ sentMsgId: "", anchor: previous.anchor, expiresAt: previous.expiresAt }]
        : [];
  const quotes = [
    ...(current.previousQuotes ?? []),
    ...prevQuoteEntries,
    ...(previous.previousQuotes ?? []),
  ].filter((quote) => quote.expiresAt > now && (quote.sentMsgId || quote.anchor));
  current.previousQuotes = quotes.slice(0, MAX_STORED_INQUIRIES);
}

export interface RegisterInquiryInput {
  originAgentId: string;
  chatId: string;
  chatName: string;
  chatType: ChatType;
  anchor?: string;
  sentMsgId?: string;
  sentMsgIds?: string[];
  questionText: string;
  topicText?: string;
  targetUserIds?: string[];
  targetNames?: string[];
  draftId?: string;
  strictReplyMatch?: boolean;
  ttlMs?: number;
}

const ASCII_STOPWORDS = new Set([
  "http",
  "https",
  "www",
  "com",
  "org",
  "net",
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "have",
  "just",
  "yes",
  "not",
  "are",
  "you",
]);

const CJK_STOPWORDS = new Set([
  "一下",
  "看下",
  "看看",
  "好的",
  "好嘞",
  "收到",
  "可以",
  "这个",
  "那个",
  "怎么",
  "现在",
  "我们",
  "你们",
  "他们",
  "什么",
  "没有",
  "已经",
  "请问",
  "麻烦",
  "谢谢",
  "感谢",
  "稍等",
  "帮忙",
  "帮我",
  "目前",
  "这边",
  "那边",
  "还是",
  "或者",
  "如果",
  "因为",
  "所以",
  "但是",
  "然后",
  "就是",
  "不是",
  "需要",
  "问题",
  "确认",
  "一下",
  "图片",
  "表情",
  "富文",
  "文本",
]);

const MIN_TOPIC_ROUTE_SCORE = 3;

function normalizeStringList(items?: string[]): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const val = (raw ?? "").trim().replace(/^@+/, "").trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function getChineseNameVariants(senderName: string): string[] {
  const name = senderName.trim();
  if (!name) return [];
  const variants = [name];
  // For 3-char Chinese full names (e.g. "李晓东"), colleagues often address them by the last 2 chars ("晓东")
  if (/^[\u4e00-\u9fff]{3}$/.test(name)) {
    variants.push(name.slice(1));
  }
  return variants;
}

export function hasExplicitInquiryTargets(
  inq: Pick<OutboundInquiry, "targetUserIds" | "targetNames">,
): boolean {
  return Boolean(
    (inq.targetUserIds && inq.targetUserIds.length > 0) ||
      (inq.targetNames && inq.targetNames.length > 0),
  );
}

export function matchesInquiryTarget(
  inq: Pick<OutboundInquiry, "targetUserIds" | "targetNames" | "questionText">,
  senderId?: string,
  senderName?: string,
): boolean {
  const sid = (senderId ?? "").trim();
  if (sid && inq.targetUserIds && inq.targetUserIds.includes(sid)) {
    return true;
  }
  const sname = (senderName ?? "").trim();
  if (!sname) return false;
  const variants = getChineseNameVariants(sname);

  if (inq.targetNames && inq.targetNames.length > 0) {
    for (const target of inq.targetNames) {
      const t = target.trim();
      if (!t) continue;
      if (variants.includes(t)) return true;
      // Also handle when targetName is full name "李晓东" and senderName is "李晓东" (covered above),
      // or targetName is 3-char name and senderName matches its suffix.
      if (/^[\u4e00-\u9fff]{3}$/.test(t) && t.slice(1) === sname) return true;
    }
  }

  // Fallback for colloquial leading addressee without @mention (e.g. "晓东看下 logid...", "龙军，这个...")
  const head = (inq.questionText ?? "").trim().slice(0, 16);
  if (head) {
    for (const v of variants) {
      if (v.length >= 2 && head.includes(v)) {
        return true;
      }
    }
  }
  return false;
}

interface TokenSet {
  longIds: Set<string>;
  asciiTokens: Set<string>;
  cjkBigrams: Set<string>;
}

function extractRoutingTokens(text: string): TokenSet {
  const longIds = new Set<string>();
  const asciiTokens = new Set<string>();
  const cjkBigrams = new Set<string>();
  if (!text) return { longIds, asciiTokens, cjkBigrams };

  // Strip @mentions and URLs' scheme/domain noise while keeping path/query tokens
  const cleaned = text
    .replace(/\[(?:富文本|图片|表情|卡片|文件|视频|语音|引用)\]/g, " ")
    .replace(/@[\u4e00-\u9fffA-Za-z0-9._-]{1,24}/g, " ");

  for (const m of cleaned.matchAll(/\d{6,}/g)) {
    longIds.add(m[0]);
  }
  for (const m of cleaned.toLowerCase().matchAll(/[a-z][a-z0-9_.-]{2,}/g)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, "");
    if (tok.length >= 3 && !ASCII_STOPWORDS.has(tok)) {
      asciiTokens.add(tok);
    }
  }
  for (const run of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = run[0];
    for (let i = 0; i < seg.length - 1; i += 1) {
      const bg = seg.slice(i, i + 2);
      if (!CJK_STOPWORDS.has(bg)) {
        cjkBigrams.add(bg);
      }
    }
  }
  return { longIds, asciiTokens, cjkBigrams };
}

export function scoreInquiryRelevance(
  msgContent: string,
  inq: Pick<OutboundInquiry, "questionText" | "topicText">,
): number {
  const msgTokens = extractRoutingTokens(msgContent);
  const inqTokens = extractRoutingTokens(`${inq.questionText ?? ""} ${inq.topicText ?? ""}`);
  let score = 0;
  for (const id of msgTokens.longIds) {
    if (inqTokens.longIds.has(id)) score += 6;
  }
  for (const tok of msgTokens.asciiTokens) {
    if (inqTokens.asciiTokens.has(tok)) score += 3;
  }
  for (const bg of msgTokens.cjkBigrams) {
    if (inqTokens.cjkBigrams.has(bg)) score += 1.5;
  }
  return score;
}

function isForegroundActive(item: OutboundInquiry, nowMs: number): boolean {
  if (item.expiresAt <= nowMs) return false;
  if (item.repliedAt == null) return true;
  return nowMs - item.repliedAt <= FOLLOW_UP_MS;
}

export class OutboundInquiryStore {
  private inquiries: OutboundInquiry[] = [];
  private storePath: string;
  private now: () => number;
  private listeners = new Set<() => void>();
  private lastVisibleSignature = "";

  constructor(storePath: string, options: { now?: () => number } = {}) {
    this.storePath = storePath;
    this.now = options.now ?? (() => Date.now());
    this.load();
  }

  private computeVisibleSignature(nowMs = this.now()): string {
    return this.inquiries
      .filter((item) => isForegroundActive(item, nowMs))
      .map((item) => item.id)
      .join(",");
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.lastVisibleSignature = this.computeVisibleSignature();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore subscriber errors
      }
    }
  }

  setStorePath(nextPath: string): void {
    if (nextPath === this.storePath) return;
    this.storePath = nextPath;
    this.load();
    this.notify();
  }

  private load(): void {
    if (!existsSync(this.storePath)) {
      this.inquiries = [];
      this.lastVisibleSignature = "";
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, "utf8")) as {
        inquiries?: OutboundInquiry[];
      };
      const records = Array.isArray(parsed.inquiries) ? parsed.inquiries : [];
      const latest = new Map<string, OutboundInquiry>();
      const now = this.now();
      let migrated = false;
      for (const item of records.sort((left, right) => right.createdAt - left.createdAt)) {
        const key = JSON.stringify([item.originAgentId, item.chatId]);
        const current = latest.get(key);
        if (current) {
          retainQuotes(current, item, now);
          migrated = true;
          continue;
        }
        if (item.replyCount > 0 && item.repliedAt == null) {
          item.repliedAt = item.createdAt;
          migrated = true;
        }
        latest.set(key, item);
      }
      this.inquiries = [...latest.values()];
      const pruned = this.pruneExpired();
      this.lastVisibleSignature = this.computeVisibleSignature(now);
      if (migrated || pruned) this.save();
    } catch {
      this.inquiries = [];
      this.lastVisibleSignature = "";
    }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.storePath), { recursive: true });
      const tmp = `${this.storePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ inquiries: this.inquiries }, null, 2), "utf8");
      renameSync(tmp, this.storePath);
    } catch (err) {
      console.error("[lark-inbox] failed to save outbound inquiries:", err);
    }
  }

  private pruneExpired(): boolean {
    const nowMs = this.now();
    const before = this.inquiries.length;
    this.inquiries = this.inquiries
      .filter((i) => i.expiresAt > nowMs && Boolean(i.originAgentId) && Boolean(i.chatId))
      .slice(0, MAX_STORED_INQUIRIES);
    return this.inquiries.length !== before;
  }

  pruneAndNotifyIfChanged(): void {
    const pruned = this.pruneExpired();
    if (pruned) {
      this.save();
    }
    const nextSignature = this.computeVisibleSignature();
    if (pruned || nextSignature !== this.lastVisibleSignature) {
      this.notify();
    }
  }

  listActive(options?: { includeSilent?: boolean }): OutboundInquiry[] {
    this.pruneExpired();
    if (options?.includeSilent) {
      return [...this.inquiries];
    }
    const nowMs = this.now();
    return this.inquiries.filter((item) => isForegroundActive(item, nowMs));
  }

  register(input: RegisterInquiryInput): OutboundInquiry {
    this.pruneExpired();
    const nowMs = this.now();
    const targetUserIds = normalizeStringList(input.targetUserIds).filter((id) => /^\d+$/.test(id));
    const targetNames = normalizeStringList(input.targetNames);
    const topicText = input.topicText?.trim().slice(0, 300) || "";
    const allSentMsgIds = normalizeStringList([
      ...(input.sentMsgId ? [input.sentMsgId] : []),
      ...(input.sentMsgIds ?? []),
    ]);
    const primarySentMsgId = allSentMsgIds[0] ?? "";
    const record: OutboundInquiry = {
      id: randomUUID(),
      originAgentId: input.originAgentId.trim(),
      chatId: input.chatId.trim(),
      chatName: input.chatName.trim() || input.chatId.trim(),
      chatType: input.chatType,
      anchor: input.anchor?.trim() ?? "",
      sentMsgId: primarySentMsgId,
      ...(allSentMsgIds.length > 1 ? { sentMsgIds: allSentMsgIds } : {}),
      questionText: input.questionText.trim().slice(0, 600),
      ...(topicText ? { topicText } : {}),
      ...(targetUserIds.length > 0 ? { targetUserIds } : {}),
      ...(targetNames.length > 0 ? { targetNames } : {}),
      ...(input.draftId ? { draftId: input.draftId } : {}),
      ...(input.strictReplyMatch ? { strictReplyMatch: true } : {}),
      createdAt: nowMs,
      expiresAt: nowMs + (input.ttlMs ?? DEFAULT_INQUIRY_TTL_MS),
      replyCount: 0,
    };
    const previous = this.inquiries.findIndex(
      (item) => item.originAgentId === record.originAgentId && item.chatId === record.chatId,
    );
    if (previous >= 0) {
      retainQuotes(record, this.inquiries[previous], nowMs);
      this.inquiries.splice(previous, 1);
    }
    this.inquiries.unshift(record);
    if (this.inquiries.length > MAX_STORED_INQUIRIES) {
      this.inquiries = this.inquiries.slice(0, MAX_STORED_INQUIRIES);
    }
    this.save();
    this.notify();
    return record;
  }

  recordReply(id: string): void {
    const item = this.inquiries.find((i) => i.id === id);
    if (!item) return;
    item.repliedAt = this.now();
    item.replyCount += 1;
    this.save();
    this.notify();
  }

  remove(id: string): boolean {
    const idx = this.inquiries.findIndex((i) => i.id === id);
    if (idx < 0) return false;
    this.inquiries.splice(idx, 1);
    this.save();
    this.notify();
    return true;
  }

  removeByChat(chatId: string, originAgentId?: string): number {
    this.pruneExpired();
    const cid = chatId.trim();
    const aid = originAgentId?.trim() ?? "";
    if (!cid) return 0;
    const before = this.inquiries.length;
    this.inquiries = this.inquiries.filter((i) => {
      if (i.chatId !== cid) return true;
      if (aid && i.originAgentId !== aid) return true;
      return false;
    });
    const removed = before - this.inquiries.length;
    if (removed > 0) {
      this.save();
      this.notify();
    }
    return removed;
  }

  private routeAmongMultipleSessions(
    pool: OutboundInquiry[],
    msgContent?: string,
  ): OutboundInquiry | null {
    const content = (msgContent ?? "").trim();
    if (!content) return null;

    // Pick best-scoring inquiry per distinct originAgentId
    const bestByAgent = new Map<string, { inquiry: OutboundInquiry; score: number }>();
    for (const inq of pool) {
      const score = scoreInquiryRelevance(content, inq);
      const prev = bestByAgent.get(inq.originAgentId);
      if (
        !prev ||
        score > prev.score ||
        (score === prev.score && inq.createdAt > prev.inquiry.createdAt)
      ) {
        bestByAgent.set(inq.originAgentId, { inquiry: inq, score });
      }
    }

    const ranked = [...bestByAgent.values()].sort(
      (a, b) => b.score - a.score || b.inquiry.createdAt - a.inquiry.createdAt,
    );
    const best = ranked[0];
    const second = ranked[1];
    if (!best || best.score < MIN_TOPIC_ROUTE_SCORE) {
      return null;
    }
    if (
      second &&
      second.score > 0 &&
      best.score < second.score * 1.5 &&
      best.score - second.score < 2
    ) {
      // Too close to call safely — avoid misrouting across sessions
      return null;
    }
    return best.inquiry;
  }

  matchReaction(params: {
    msgId: string;
    senderId?: string;
    senderName?: string;
  }): OutboundInquiry | null {
    this.pruneExpired();
    const msgId = (params.msgId ?? "").trim();
    if (!msgId) return null;

    const nowMs = this.now();
    const matched = this.inquiries
      .filter(
        (inq) =>
          inq.sentMsgId === msgId ||
          Boolean(inq.sentMsgIds?.includes(msgId)) ||
          Boolean(
            inq.previousQuotes?.some((quote) => quote.expiresAt > nowMs && quote.sentMsgId === msgId),
          ),
      )
      .sort((a, b) => b.createdAt - a.createdAt);

    if (matched.length === 0) return null;

    const senderId = (params.senderId ?? "").trim();
    const senderName = (params.senderName ?? "").trim();

    for (const inq of matched) {
      if (
        (inq.chatType === "group" || inq.chatType === "topic_group") &&
        hasExplicitInquiryTargets(inq)
      ) {
        const hasTargetIds = Boolean(inq.targetUserIds && inq.targetUserIds.length > 0);
        const canVerifyTarget =
          (hasTargetIds && Boolean(senderId)) || Boolean(senderName);
        if (canVerifyTarget && !matchesInquiryTarget(inq, senderId, senderName)) {
          continue;
        }
      }
      return inq;
    }

    return null;
  }

  matchIncoming(
    msg: Pick<
      RawLarkMessage,
      "chatId" | "chatType" | "anchor" | "rootId" | "parentId" | "createTime" | "atMeDirect" | "atAll" | "mentionsOthers"
    > & {
      senderId?: string;
      senderName?: string;
      content?: string;
    },
    options: { isGroupFollowUp?: boolean } = {},
  ): OutboundInquiry | null {
    this.pruneExpired();
    const candidates = this.inquiries
      .filter((i) => i.chatId === msg.chatId)
      .sort((a, b) => b.createdAt - a.createdAt);
    if (candidates.length === 0) return null;

    // 1. Direct quote reply or thread reply to our exact sent message(s) / topic anchor
    const matchesQuote = ({
      sentMsgId,
      sentMsgIds,
      anchor,
    }: Pick<OutboundInquiry, "sentMsgId" | "sentMsgIds" | "anchor">) => {
      const refs = [msg.parentId, msg.rootId, msg.anchor];
      if (sentMsgId && refs.includes(sentMsgId)) return true;
      if (sentMsgIds && sentMsgIds.some((id) => id && refs.includes(id))) return true;
      return Boolean(anchor && (msg.anchor === anchor || msg.rootId === anchor));
    };
    for (const inq of candidates) {
      if (matchesQuote(inq)) return inq;
    }
    for (const inq of candidates) {
      if (inq.previousQuotes?.some((quote) => quote.expiresAt > this.now() && matchesQuote(quote))) {
        return inq;
      }
    }

    const msgTsMs = msg.createTime > 0 ? msg.createTime * 1000 : this.now();

    // 2. Direct P2P reply after our outbound DM inquiry:
    //    - Within P2P_ACTIVE_WINDOW_MS (15m): allow short unquoted acknowledgements/replies
    //      (unless the message explicitly quotes an unrelated message via parentId).
    //    - After 15m (or when quoting another message): require topic/content relevance so unrelated chats are never hijacked.
    if (msg.chatType === "p2p") {
      const quotesOtherMessage = Boolean(msg.parentId?.trim());
      const eligible = candidates.filter((inq) => {
        const elapsed = msgTsMs - (inq.repliedAt ?? inq.createdAt);
        if (msgTsMs < inq.createdAt - 5_000) return false;
        if (!quotesOtherMessage && elapsed <= P2P_ACTIVE_WINDOW_MS) return true;
        return scoreInquiryRelevance(msg.content ?? "", inq) >= MIN_TOPIC_ROUTE_SCORE;
      });
      if (eligible.length === 0) return null;
      const distinctAgents = new Set(eligible.map((i) => i.originAgentId));
      if (distinctAgents.size === 1) return eligible[0];
      return this.routeAmongMultipleSessions(eligible, msg.content);
    }

    // 3. Group active reply: explicitly @-mentioned me or follow-up soon after our inquiry
    if ((msg.chatType === "group" || msg.chatType === "topic_group") && !msg.mentionsOthers && !msg.atAll) {
      const eligible: OutboundInquiry[] = [];
      for (const inq of candidates) {
        // Cross-workspace inquiries sent into a chat bound to another workspace must only
        // match explicit quote/thread replies (step 1) so they never hijack normal group messages.
        if (inq.strictReplyMatch) continue;
        const elapsed = msgTsMs - (inq.repliedAt ?? inq.createdAt);
        if (msgTsMs < inq.createdAt - 5_000) continue;

        const topicRelevant =
          scoreInquiryRelevance(msg.content ?? "", inq) >= MIN_TOPIC_ROUTE_SCORE;

        if (elapsed <= GROUP_ACTIVE_WINDOW_MS && (msg.atMeDirect || options.isGroupFollowUp)) {
          eligible.push(inq);
        } else if (
          msg.atMeDirect &&
          elapsed <= GROUP_TOPIC_MATCH_WINDOW_MS &&
          topicRelevant
        ) {
          eligible.push(inq);
        }
      }
      if (eligible.length === 0) return null;

      const distinctAgents = new Set(eligible.map((i) => i.originAgentId));
      if (distinctAgents.size === 1) {
        const single = eligible[0];
        const hasTargets = hasExplicitInquiryTargets(single);
        const hasSenderInfo = Boolean(msg.senderId?.trim() || msg.senderName?.trim());
        if (
          hasTargets &&
          hasSenderInfo &&
          !matchesInquiryTarget(single, msg.senderId, msg.senderName) &&
          scoreInquiryRelevance(msg.content ?? "", single) < MIN_TOPIC_ROUTE_SCORE
        ) {
          return null;
        }
        return single;
      }

      // Multi-session concurrent group:
      // Layer 1: target-person routing (sender matches who the inquiry asked)
      const targetMatched = eligible.filter((inq) =>
        matchesInquiryTarget(inq, msg.senderId, msg.senderName),
      );
      if (targetMatched.length > 0) {
        const matchedAgents = new Set(targetMatched.map((i) => i.originAgentId));
        if (matchedAgents.size === 1) {
          return targetMatched[0];
        }
        // Multiple sessions asked the same person -> disambiguate by topic/content
        return this.routeAmongMultipleSessions(targetMatched, msg.content);
      }

      // Layer 2: topic/content routing across active sessions (returns null if ambiguous)
      return this.routeAmongMultipleSessions(eligible, msg.content);
    }

    return null;
  }
}
