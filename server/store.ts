import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  getChannelAllowChatIds,
  getChannelExcludeChatIds,
  isAutoReplyActiveForAnyChannel,
  resolveAutoReplyPolicies,
  type ChatType,
  type DraftItem,
  type IncomingMessage,
  type LarkInboxSettings,
  type LarkReactionType,
  type ReplyConfidence,
  type ReplyDecision,
  type ReplyMode,
  type SuggestedAction,
} from "../shared/contracts";
import { parseCsvList } from "./paths";

const MAX_STORED_DRAFTS = 200;

export function formatPendingAutoIgnoreReason(maxAgeMs: number): string {
  const hourMs = 60 * 60 * 1000;
  if (maxAgeMs >= hourMs && maxAgeMs % hourMs === 0) {
    return `超过 ${maxAgeMs / hourMs} 小时未处理，已自动忽略`;
  }
  if (maxAgeMs >= 60_000) {
    return `超过 ${Math.round(maxAgeMs / 60_000)} 分钟未处理，已自动忽略`;
  }
  return `超过 ${Math.max(1, Math.round(maxAgeMs / 1000))} 秒未处理，已自动忽略`;
}

export function makeGroupKey(chatId: string, anchor: string): string {
  return `${chatId}::${anchor || ""}`;
}

export interface UpsertDraftInput {
  chatId: string;
  chatName: string;
  chatType: ChatType;
  anchor: string;
  latestMsgId: string;
  replyMode: ReplyMode;
  messages: IncomingMessage[];
  draftText: string;
  markdown?: boolean;
  images?: string[];
  files?: string[];
  forwardMsgIds?: string[];
  forwardMerge?: boolean;
  reasoning: string;
  suggestedAction: SuggestedAction;
  reactionType?: LarkReactionType;
  decision?: ReplyDecision;
  confidence?: ReplyConfidence;
  handoffSummary?: string;
  needsOwnerFollowUp?: boolean;
  originAgentId?: string;
  isOutboundInquiry?: boolean;
  isSelfCommand?: boolean;
  agentId: string;
}

export function evaluateOutboundAutoSend(
  settings: LarkInboxSettings,
  chatId: string,
  chatType: ChatType,
): AutoReplyEvaluation {
  if (!isAutoReplyActiveForAnyChannel(settings)) {
    return { allow: false, reason: "免确认自动回复未开启，已进入收件箱待你确认发送" };
  }
  const channelKey: "dm" | "group" | "all" =
    chatType === "p2p" ? "dm" : chatType === "group" || chatType === "topic_group" ? "group" : "all";
  const excludedChats = new Set(getChannelExcludeChatIds(settings, channelKey));
  if (excludedChats.has(chatId)) {
    return { allow: false, reason: "该会话在免确认排除名单中，已进入收件箱待你确认发送" };
  }
  const policies = resolveAutoReplyPolicies(settings);
  const channelPolicy =
    chatType === "p2p"
      ? policies.dm
      : chatType === "group" || chatType === "topic_group"
        ? policies.group
        : policies.dm === "all" && policies.group === "all"
          ? "all"
          : policies.dm === "allowlist" || policies.group === "allowlist"
            ? "allowlist"
            : "off";

  if (channelPolicy === "off") {
    return {
      allow: false,
      reason:
        chatType === "p2p"
          ? "私聊免确认未开启，已进入收件箱待你确认发送"
          : "群聊免确认未开启，已进入收件箱待你确认发送",
    };
  }
  if (channelPolicy === "all") {
    return { allow: true, reason: chatType === "p2p" ? "命中全部私聊免确认策略" : "命中全部群聊免确认策略" };
  }
  const allowedChats = new Set(getChannelAllowChatIds(settings, channelKey));
  if (allowedChats.has(chatId)) {
    return { allow: true, reason: "命中免确认会话白名单" };
  }
  return { allow: false, reason: "目标会话不在免确认白名单中，已进入收件箱待你确认发送" };
}

export interface GroupAutoReplyState {
  recentFollowUps: number;
  alreadyHandoffAcked: boolean;
}

export interface AutoReplyEvaluation {
  allow: boolean;
  reason: string;
}

export function evaluateAutoReply(
  settings: LarkInboxSettings,
  draft: Pick<DraftItem, "chatId" | "messages" | "suggestedAction"> & {
    chatType?: ChatType;
    decision?: ReplyDecision;
    confidence?: ReplyConfidence;
  },
  groupState?: GroupAutoReplyState,
): AutoReplyEvaluation {
  if (!isAutoReplyActiveForAnyChannel(settings)) {
    return { allow: false, reason: "自动回复未开启" };
  }
  if (draft.suggestedAction !== "reply" && draft.suggestedAction !== "react") {
    return { allow: false, reason: "AI 建议忽略或无需回复" };
  }

  const channelKey: "dm" | "group" | "all" =
    draft.chatType === "p2p"
      ? "dm"
      : draft.chatType === "group" || draft.chatType === "topic_group"
        ? "group"
        : "all";
  const excludedChats = new Set(getChannelExcludeChatIds(settings, channelKey));
  if (excludedChats.has(draft.chatId)) {
    return { allow: false, reason: "该会话在免确认排除名单中，需人工确认" };
  }

  const policies = resolveAutoReplyPolicies(settings);
  const channelPolicy =
    draft.chatType === "p2p"
      ? policies.dm
      : draft.chatType === "group" || draft.chatType === "topic_group"
        ? policies.group
        : policies.dm === "all" && policies.group === "all"
          ? "all"
          : policies.dm === "allowlist" || policies.group === "allowlist"
            ? "allowlist"
            : "off";

  if (channelPolicy === "off") {
    return {
      allow: false,
      reason: draft.chatType === "p2p" ? "私聊免确认未开启" : "群聊免确认未开启",
    };
  }

  const requiredKeywords = parseCsvList(settings.autoReplyKeywords).map((k) => k.toLowerCase());
  const matchesKeywords = (): boolean => {
    if (requiredKeywords.length === 0) return true;
    const joined = draft.messages.map((m) => m.content.toLowerCase()).join("\n");
    return requiredKeywords.some((kw) => joined.includes(kw));
  };

  if (channelPolicy === "all") {
    if (!matchesKeywords()) {
      return { allow: false, reason: "未命中自动回复关键词限制" };
    }
  } else {
    const allowedChats = new Set(getChannelAllowChatIds(settings, channelKey));
    const allowedSenders = new Set(parseCsvList(settings.autoReplySenderIds));

    if (allowedChats.size === 0 && allowedSenders.size === 0 && requiredKeywords.length === 0) {
      return { allow: false, reason: "白名单模式尚未配置任何会话、发送者或关键词" };
    }

    const chatMatched = allowedChats.size === 0 || allowedChats.has(draft.chatId);
    const senderMatched =
      allowedSenders.size === 0 ||
      draft.messages.some(
        (m) => allowedSenders.has(m.senderId) || (m.senderName && allowedSenders.has(m.senderName)),
      );

    if (!chatMatched || !senderMatched || !matchesKeywords()) {
      return { allow: false, reason: "未命中自动回复白名单" };
    }
  }

  const mode = settings.autoReplyMode ?? "smart";
  const decision = draft.decision;

  if (decision === "ignore") {
    return { allow: false, reason: "AI 判定无需回复" };
  }
  if (decision === "need_human") {
    return { allow: false, reason: "AI 判定需主人人工确认后再发" };
  }

  if (mode === "rule_only" || !decision) {
    return { allow: true, reason: "命中自动回复范围规则" };
  }

  if (decision === "auto_answer" || decision === "react_only") {
    const conf = draft.confidence ?? "medium";
    if (conf === "low") {
      return { allow: false, reason: "结论置信度为 low，退回人工确认" };
    }
    if (settings.autoReplyMinConfidence === "high" && conf !== "high") {
      return { allow: false, reason: `置信度为 ${conf}（低于阈值 high），退回人工确认` };
    }
    return {
      allow: true,
      reason:
        decision === "react_only"
          ? `高置信轻量表情回应（confidence=${conf}）`
          : `高置信直接回答（confidence=${conf}）`,
    };
  }

  if (decision === "collect_info") {
    if (!settings.autoReplyAllowCollectInfo) {
      return { allow: false, reason: "未开启前置信息收集自动追问" };
    }
    const maxFollowUps = settings.autoReplyMaxFollowUps ?? 2;
    const recentFollowUps = groupState?.recentFollowUps ?? 0;
    if (maxFollowUps <= 0 || recentFollowUps >= maxFollowUps) {
      return {
        allow: false,
        reason: `已达连续前置追问上限（${maxFollowUps} 轮），退回人工处理`,
      };
    }
    return { allow: true, reason: `允许前置追问收集信息（第 ${recentFollowUps + 1}/${maxFollowUps} 轮）` };
  }

  if (decision === "handoff_ack") {
    if (!settings.autoReplyAllowHandoffAck) {
      return { allow: false, reason: "未开启转达真人兜底回复" };
    }
    if (groupState?.alreadyHandoffAcked) {
      return { allow: false, reason: "该会话近期已发过转达真人兜底，避免重复刷屏" };
    }
    return { allow: true, reason: "发送转达真人兜底回复并提醒主人接管" };
  }

  return { allow: false, reason: "未知自动回复决策" };
}

export function shouldAutoReply(
  settings: LarkInboxSettings,
  draft: Pick<DraftItem, "chatId" | "messages" | "suggestedAction"> & {
    chatType?: ChatType;
    decision?: ReplyDecision;
    confidence?: ReplyConfidence;
  },
  groupState?: GroupAutoReplyState,
): boolean {
  return evaluateAutoReply(settings, draft, groupState).allow;
}

export class DraftStore {
  private drafts: DraftItem[] = [];
  private statePath: string;
  private listeners = new Set<() => void>();

  constructor(statePath: string) {
    this.statePath = statePath;
    this.load();
  }

  setStatePath(nextPath: string): void {
    if (nextPath === this.statePath) return;
    this.statePath = nextPath;
    this.load();
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber callback errors
      }
    }
  }

  private load(): void {
    if (!existsSync(this.statePath)) {
      this.drafts = [];
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as {
        drafts?: DraftItem[];
      };
      this.drafts = Array.isArray(parsed.drafts) ? parsed.drafts : [];
    } catch {
      this.drafts = [];
    }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmpPath = `${this.statePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify({ drafts: this.drafts }, null, 2), "utf8");
      renameSync(tmpPath, this.statePath);
    } catch (err) {
      console.error("[lark-inbox] failed to persist drafts:", err);
    }
  }

  list(): DraftItem[] {
    const rank = (status: DraftItem["status"]): number => {
      if (status === "processing") return 0;
      if (status === "pending") return 1;
      return 2;
    };
    return [...this.drafts].sort((a, b) => {
      const ra = rank(a.status);
      const rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      return b.updatedAt - a.updatedAt;
    });
  }

  listPending(): DraftItem[] {
    return this.drafts
      .filter((d) => d.status === "pending")
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  pendingCount(): number {
    let count = 0;
    for (const d of this.drafts) {
      if (d.status === "pending") count += 1;
    }
    return count;
  }

  getById(id: string): DraftItem | null {
    return this.drafts.find((d) => d.id === id) ?? null;
  }

  findPendingByGroup(chatId: string, anchor: string): DraftItem | null {
    const key = makeGroupKey(chatId, anchor);
    const exact = this.drafts.find((d) => d.status === "pending" && d.groupKey === key);
    if (exact) return exact;
    if (!anchor) return null;
    return (
      this.drafts.find(
        (d) =>
          d.status === "pending" &&
          d.chatId === chatId &&
          !d.anchor &&
          (d.latestMsgId === anchor || d.messages.some((m) => m.msgId === anchor)),
      ) ?? null
    );
  }

  findActiveByGroup(chatId: string, anchor: string): DraftItem | null {
    const key = makeGroupKey(chatId, anchor);
    const exact = this.drafts.find(
      (d) => (d.status === "processing" || d.status === "pending") && d.groupKey === key,
    );
    if (exact) return exact;
    if (!anchor) return null;
    // If a main-chat message (anchor="") was later quoted into a Feishu quote/thread chain
    // whose anchor equals that message's msgId, merge into the existing draft instead of
    // splitting one continuous conversation into two separate topics.
    return (
      this.drafts.find(
        (d) =>
          (d.status === "processing" || d.status === "pending") &&
          d.chatId === chatId &&
          !d.anchor &&
          (d.latestMsgId === anchor || d.messages.some((m) => m.msgId === anchor)),
      ) ?? null
    );
  }

  wasCancelledForBatch(chatId: string, anchor: string, latestMsgId: string): boolean {
    if (!latestMsgId) return false;
    const key = makeGroupKey(chatId, anchor);
    // this.drafts is ordered newest-first; only consider the latest draft for this batch.
    // If an older draft was ignored (e.g. auto-ignored when owner typed /ai) and a newer
    // processing/pending draft is now active for the same quoted message, it is NOT cancelled.
    const latestMatching = this.drafts.find(
      (d) =>
        d.groupKey === key &&
        (d.latestMsgId === latestMsgId || d.messages.some((m) => m.msgId === latestMsgId)),
    );
    return latestMatching?.status === "ignored";
  }

  upsertProcessing(input: {
    chatId: string;
    chatName: string;
    chatType: ChatType;
    anchor: string;
    latestMsgId: string;
    replyMode: ReplyMode;
    messages: IncomingMessage[];
    agentId?: string;
    isSelfCommand?: boolean;
  }): DraftItem {
    const now = Date.now();
    const groupKey = makeGroupKey(input.chatId, input.anchor);
    const existing = this.findActiveByGroup(input.chatId, input.anchor);

    if (existing) {
      const seenMsgIds = new Set(existing.messages.map((m) => m.msgId));
      const mergedMessages = [...existing.messages];
      for (const msg of input.messages) {
        if (!seenMsgIds.has(msg.msgId)) {
          mergedMessages.push(msg);
          seenMsgIds.add(msg.msgId);
        }
      }
      mergedMessages.sort((a, b) => a.timestamp - b.timestamp);
      if (input.anchor && !existing.anchor) {
        existing.anchor = input.anchor;
        existing.groupKey = groupKey;
      }
      existing.chatName = input.chatName || existing.chatName;
      existing.chatType = input.chatType !== "unknown" ? input.chatType : existing.chatType;
      existing.latestMsgId = input.latestMsgId || existing.latestMsgId;
      existing.replyMode = input.replyMode;
      existing.messages = mergedMessages.slice(-20);
      if (input.agentId) existing.agentId = input.agentId;
      if (input.isSelfCommand) {
        existing.isSelfCommand = true;
      } else if (input.isSelfCommand === false && !existing.isSelfCommand) {
        existing.isSelfCommand = false;
      }
      existing.updatedAt = now;
      this.save();
      this.notify();
      return existing;
    }

    const created: DraftItem = {
      id: randomUUID(),
      groupKey,
      status: "processing",
      chatId: input.chatId,
      chatName: input.chatName || input.chatId,
      chatType: input.chatType,
      anchor: input.anchor,
      latestMsgId: input.latestMsgId,
      replyMode: input.replyMode,
      messages: input.messages.slice(-20),
      draftText: "",
      reasoning: "AI 正在排查上下文并起草回复...",
      suggestedAction: "reply",
      ...(input.isSelfCommand ? { isSelfCommand: true } : {}),
      agentId: input.agentId ?? "",
      autoReplied: false,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      sentResult: null,
      version: 1,
    };

    this.drafts.unshift(created);
    this.save();
    this.notify();
    return created;
  }

  attachProcessingAgent(id: string, agentId: string): void {
    const item = this.drafts.find((d) => d.id === id);
    if (!item || !agentId) return;
    if (item.agentId !== agentId) {
      item.agentId = agentId;
      item.updatedAt = Date.now();
      this.save();
      this.notify();
    }
  }

  dismissProcessingByGroup(chatId: string, anchor: string, reason: string): DraftItem | null {
    const key = makeGroupKey(chatId, anchor);
    const item = this.drafts.find((d) => d.status === "processing" && d.groupKey === key);
    if (!item) return null;
    return this.markIgnored(item.id, reason);
  }

  dismissSupersededByOwnerReplyDetailed(
    chatId: string,
    anchor: string,
    parentId: string,
    reason = "检测到你已在飞书手动回复，已自动忽略旧草稿",
  ): { count: number; cancelledProcessingAgentIds: string[] } {
    const now = Date.now();
    let count = 0;
    const cancelledProcessingAgentIds: string[] = [];
    for (const d of this.drafts) {
      if (d.chatId !== chatId || (d.status !== "pending" && d.status !== "processing")) continue;
      if (d.isOutboundInquiry || d.isSelfCommand) continue;
      const matchesDm = d.chatType === "p2p";
      const matchesGroupDirectReply = d.chatType !== "topic_group" && !anchor;
      const matchesAnchor = d.anchor === anchor;
      const matchesPromotedRoot =
        !d.anchor &&
        ((Boolean(anchor) && (d.latestMsgId === anchor || d.messages.some((m) => m.msgId === anchor))) ||
          (Boolean(parentId) &&
            (d.latestMsgId === parentId || d.messages.some((m) => m.msgId === parentId))));
      if (matchesDm || matchesGroupDirectReply || matchesAnchor || matchesPromotedRoot) {
        if (d.status === "processing" && d.agentId && !cancelledProcessingAgentIds.includes(d.agentId)) {
          cancelledProcessingAgentIds.push(d.agentId);
        }
        d.status = "ignored";
        d.resolvedAt = now;
        d.updatedAt = now;
        d.sentResult = reason;
        d.version += 1;
        count += 1;
      }
    }
    if (count > 0) {
      this.save();
      this.notify();
    }
    return { count, cancelledProcessingAgentIds };
  }

  dismissSupersededByOwnerReply(
    chatId: string,
    anchor: string,
    parentId: string,
    reason = "检测到你已在飞书手动回复，已自动忽略旧草稿",
  ): number {
    return this.dismissSupersededByOwnerReplyDetailed(chatId, anchor, parentId, reason).count;
  }

  getGroupAutoReplyState(
    chatId: string,
    anchor: string,
    windowMs = 30 * 60 * 1000,
    nowMs = Date.now(),
  ): GroupAutoReplyState {
    const key = makeGroupKey(chatId, anchor);
    const sentForGroup = this.drafts
      .filter((d) => d.status === "sent" && d.groupKey === key)
      .sort((a, b) => (b.resolvedAt ?? b.updatedAt) - (a.resolvedAt ?? a.updatedAt));

    let recentFollowUps = 0;
    let alreadyHandoffAcked = false;
    let countingConsecutiveFollowUps = true;

    for (const item of sentForGroup) {
      const ts = item.resolvedAt ?? item.updatedAt;
      if (nowMs - ts > windowMs) break;
      // Once the owner sent a manual reply, reset prior auto-reply follow-up & handoff history.
      if (!item.autoReplied) break;
      if (item.decision === "handoff_ack") {
        alreadyHandoffAcked = true;
        countingConsecutiveFollowUps = false;
      } else if (item.decision === "collect_info") {
        if (countingConsecutiveFollowUps) recentFollowUps += 1;
      } else if (item.decision === "auto_answer") {
        countingConsecutiveFollowUps = false;
      }
    }

    return { recentFollowUps, alreadyHandoffAcked };
  }

  upsertPending(input: UpsertDraftInput): { draft: DraftItem; merged: boolean } {
    const now = Date.now();
    const groupKey = makeGroupKey(input.chatId, input.anchor);
    const existing = this.findActiveByGroup(input.chatId, input.anchor);

    if (existing) {
      const wasProcessing = existing.status === "processing";
      const seenMsgIds = new Set(existing.messages.map((m) => m.msgId));
      const mergedMessages = [...existing.messages];
      for (const msg of input.messages) {
        if (!seenMsgIds.has(msg.msgId)) {
          mergedMessages.push(msg);
          seenMsgIds.add(msg.msgId);
        }
      }
      mergedMessages.sort((a, b) => a.timestamp - b.timestamp);

      existing.status = "pending";
      if (input.anchor && !existing.anchor) {
        existing.anchor = input.anchor;
        existing.groupKey = groupKey;
      }
      existing.chatName = input.chatName || existing.chatName;
      existing.chatType = input.chatType !== "unknown" ? input.chatType : existing.chatType;
      existing.latestMsgId = input.latestMsgId || existing.latestMsgId;
      existing.replyMode = input.replyMode;
      existing.messages = mergedMessages.slice(-20);
      existing.draftText = input.draftText;
      existing.markdown = input.markdown;
      existing.images = input.images && input.images.length > 0 ? [...input.images] : undefined;
      existing.files = input.files && input.files.length > 0 ? [...input.files] : undefined;
      existing.forwardMsgIds =
        input.forwardMsgIds && input.forwardMsgIds.length > 0 ? [...input.forwardMsgIds] : undefined;
      existing.forwardMerge = input.forwardMerge;
      existing.reasoning = input.reasoning;
      existing.suggestedAction = input.suggestedAction;
      existing.reactionType = input.reactionType;
      existing.decision = input.decision;
      existing.confidence = input.confidence;
      existing.handoffSummary = input.handoffSummary;
      existing.needsOwnerFollowUp = input.needsOwnerFollowUp;
      if (input.originAgentId) existing.originAgentId = input.originAgentId;
      if (input.isOutboundInquiry !== undefined) existing.isOutboundInquiry = input.isOutboundInquiry;
      if (input.isSelfCommand !== undefined) existing.isSelfCommand = input.isSelfCommand;
      existing.agentId = input.agentId || existing.agentId;
      existing.updatedAt = now;
      existing.version = wasProcessing ? 1 : existing.version + 1;
      this.save();
      this.notify();
      return { draft: existing, merged: !wasProcessing };
    }

    const created: DraftItem = {
      id: randomUUID(),
      groupKey,
      status: "pending",
      chatId: input.chatId,
      chatName: input.chatName || input.chatId,
      chatType: input.chatType,
      anchor: input.anchor,
      latestMsgId: input.latestMsgId,
      replyMode: input.replyMode,
      messages: input.messages.slice(-20),
      draftText: input.draftText,
      ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
      ...(input.images && input.images.length > 0 ? { images: [...input.images] } : {}),
      ...(input.files && input.files.length > 0 ? { files: [...input.files] } : {}),
      ...(input.forwardMsgIds && input.forwardMsgIds.length > 0
        ? { forwardMsgIds: [...input.forwardMsgIds] }
        : {}),
      ...(input.forwardMerge !== undefined ? { forwardMerge: input.forwardMerge } : {}),
      reasoning: input.reasoning,
      suggestedAction: input.suggestedAction,
      reactionType: input.reactionType,
      decision: input.decision,
      confidence: input.confidence,
      handoffSummary: input.handoffSummary,
      needsOwnerFollowUp: input.needsOwnerFollowUp,
      ...(input.originAgentId ? { originAgentId: input.originAgentId } : {}),
      ...(input.isOutboundInquiry !== undefined
        ? { isOutboundInquiry: input.isOutboundInquiry }
        : {}),
      ...(input.isSelfCommand !== undefined ? { isSelfCommand: input.isSelfCommand } : {}),
      agentId: input.agentId,
      autoReplied: false,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      sentResult: null,
      version: 1,
    };

    this.drafts.unshift(created);
    if (this.drafts.length > MAX_STORED_DRAFTS) {
      const pending = this.drafts.filter((d) => d.status === "pending");
      const resolved = this.drafts
        .filter((d) => d.status !== "pending")
        .slice(0, Math.max(0, MAX_STORED_DRAFTS - pending.length));
      this.drafts = [...pending, ...resolved];
    }
    this.save();
    this.notify();
    return { draft: created, merged: false };
  }

  markSent(
    id: string,
    options: { draftText?: string; replyMode?: ReplyMode; sentResult: string; autoReplied?: boolean },
  ): DraftItem | null {
    const item = this.drafts.find((d) => d.id === id);
    if (!item) return null;
    const now = Date.now();
    if (options.draftText !== undefined) item.draftText = options.draftText;
    if (options.replyMode !== undefined) item.replyMode = options.replyMode;
    item.status = "sent";
    item.autoReplied = Boolean(options.autoReplied);
    item.sentResult = options.sentResult;
    item.updatedAt = now;
    item.resolvedAt = now;
    item.version += 1;
    this.save();
    this.notify();
    return item;
  }

  markFailed(id: string, errorMessage: string): DraftItem | null {
    const item = this.drafts.find((d) => d.id === id);
    if (!item) return null;
    item.sentResult = errorMessage;
    item.updatedAt = Date.now();
    item.version += 1;
    this.save();
    this.notify();
    return item;
  }

  markIgnored(id: string, reason?: string): DraftItem | null {
    const item = this.drafts.find((d) => d.id === id);
    if (!item) return null;
    const now = Date.now();
    item.status = "ignored";
    item.sentResult = reason || "主人选择忽略";
    item.updatedAt = now;
    item.resolvedAt = now;
    item.version += 1;
    this.save();
    this.notify();
    return item;
  }

  expireStalePending(maxAgeMs: number, nowMs = Date.now(), reason?: string): number {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return 0;
    const resolvedReason = reason || formatPendingAutoIgnoreReason(maxAgeMs);
    let count = 0;
    for (const d of this.drafts) {
      if (d.status !== "pending") continue;
      if (nowMs - d.updatedAt < maxAgeMs) continue;
      d.status = "ignored";
      d.sentResult = resolvedReason;
      d.updatedAt = nowMs;
      d.resolvedAt = nowMs;
      d.version += 1;
      count += 1;
    }
    if (count > 0) {
      this.save();
      this.notify();
    }
    return count;
  }

  deleteById(id: string): boolean {
    const idx = this.drafts.findIndex((d) => d.id === id);
    if (idx < 0) return false;
    this.drafts.splice(idx, 1);
    this.save();
    this.notify();
    return true;
  }
}
