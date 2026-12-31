import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const ReplyModeSchema = z.enum(["direct", "quote", "thread"]);
export type ReplyMode = z.infer<typeof ReplyModeSchema>;

export const ChatTypeSchema = z.enum(["p2p", "group", "topic_group", "unknown"]);
export type ChatType = z.infer<typeof ChatTypeSchema>;

export const DraftStatusSchema = z.enum(["processing", "pending", "sent", "ignored", "failed"]);
export type DraftStatus = z.infer<typeof DraftStatusSchema>;

export const SuggestedActionSchema = z.enum(["reply", "react", "ignore"]);
export type SuggestedAction = z.infer<typeof SuggestedActionSchema>;

export const QUICK_LARK_REACTIONS = [
  { type: "OK", emoji: "👌", label: "OK" },
  { type: "THUMBSUP", emoji: "👍", label: "赞" },
  { type: "DONE", emoji: "✅", label: "收到" },
  { type: "THANKS", emoji: "🙏", label: "感谢" },
  { type: "JIAYI", emoji: "+1", label: "+1" },
  { type: "APPLAUSE", emoji: "👏", label: "鼓掌" },
  { type: "HEART", emoji: "❤️", label: "比心" },
] as const;

export const LarkReactionTypeSchema = z.enum([
  "OK",
  "THUMBSUP",
  "DONE",
  "THANKS",
  "JIAYI",
  "APPLAUSE",
  "HEART",
]);
export type LarkReactionType = z.infer<typeof LarkReactionTypeSchema>;

export function formatReactionLabel(reactionType?: string | null): string {
  const found = QUICK_LARK_REACTIONS.find((r) => r.type === reactionType);
  return found ? `${found.emoji} ${found.label}` : reactionType || "👌 OK";
}

export const SessionModeSchema = z.enum([
  "per_chat_background",
  "per_chat_visible",
  "shared",
]);
export type SessionMode = z.infer<typeof SessionModeSchema>;

export const PermissionModeSchema = z.enum(["full-access", "auto", "default"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const AutoReplyScopeSchema = z.enum(["allowlist", "dm_only", "all"]);
export type AutoReplyScope = z.infer<typeof AutoReplyScopeSchema>;

export const AutoReplyChannelPolicySchema = z.enum(["off", "allowlist", "all"]);
export type AutoReplyChannelPolicy = z.infer<typeof AutoReplyChannelPolicySchema>;

export const ChannelHandlingModeSchema = z.enum([
  "off",
  "allowlist_auto",
  "allowlist_confirm",
  "all_confirm",
  "all_allowlist_auto",
  "all_auto",
]);
export type ChannelHandlingMode = z.infer<typeof ChannelHandlingModeSchema>;

export const ReplyToneSchema = z.enum(["casual", "concise", "polite"]);
export type ReplyTone = z.infer<typeof ReplyToneSchema>;

export const AutoReplyModeSchema = z.enum(["smart", "rule_only"]);
export type AutoReplyMode = z.infer<typeof AutoReplyModeSchema>;

export const PreRouterModeSchema = z.enum(["active", "shadow"]);
export type PreRouterMode = z.infer<typeof PreRouterModeSchema>;

export const ReplyConfidenceSchema = z.enum(["high", "medium", "low"]);
export type ReplyConfidence = z.infer<typeof ReplyConfidenceSchema>;

export const ReplyDecisionSchema = z.enum([
  "auto_answer",
  "react_only",
  "collect_info",
  "handoff_ack",
  "need_human",
  "ignore",
]);
export type ReplyDecision = z.infer<typeof ReplyDecisionSchema>;

export const ChatWorkspaceBindingSchema = z.object({
  projectId: z.string().trim().default(""),
  workspaceId: z.string().trim().default(""),
  agentId: z.string().trim().default(""),
  cwd: z.string().trim().default(""),
  label: z.string().trim().default(""),
});
export type ChatWorkspaceBinding = z.infer<typeof ChatWorkspaceBindingSchema>;

export function stripStaleBoundAgent(
  binding: ChatWorkspaceBinding | null | undefined,
  staleAgentIds: ReadonlySet<string> | readonly string[],
): ChatWorkspaceBinding | null {
  if (!binding) return null;
  const staleSet = staleAgentIds instanceof Set ? staleAgentIds : new Set(staleAgentIds);
  const agentId = binding.agentId?.trim() || "";
  if (!agentId || !staleSet.has(agentId)) {
    return binding;
  }
  const projectId = binding.projectId?.trim() || "";
  const workspaceId = binding.workspaceId?.trim() || "";
  const cwd = binding.cwd?.trim() || "";
  if (!projectId && !workspaceId && !cwd) {
    return null;
  }
  const cwdLabel = cwd ? cwd.split("/").filter(Boolean).pop() || cwd : "";
  return {
    projectId,
    workspaceId,
    agentId: "",
    cwd,
    label: cwdLabel,
  };
}

export function pruneStaleBoundAgentsFromChatWorkspaces(
  chatWorkspaces: Record<string, ChatWorkspaceBinding> | undefined,
  staleAgentIds: ReadonlySet<string> | readonly string[],
): {
  changed: boolean;
  nextMap: Record<string, ChatWorkspaceBinding>;
  clearedChatIds: string[];
} {
  const source = chatWorkspaces ?? {};
  const staleSet = staleAgentIds instanceof Set ? staleAgentIds : new Set(staleAgentIds);
  if (staleSet.size === 0) {
    return { changed: false, nextMap: source, clearedChatIds: [] };
  }
  const nextMap: Record<string, ChatWorkspaceBinding> = {};
  const clearedChatIds: string[] = [];
  let changed = false;
  for (const [chatId, binding] of Object.entries(source)) {
    const agentId = binding?.agentId?.trim() || "";
    if (agentId && staleSet.has(agentId)) {
      changed = true;
      clearedChatIds.push(chatId);
      const stripped = stripStaleBoundAgent(binding, staleSet);
      if (stripped) {
        nextMap[chatId] = stripped;
      }
      continue;
    }
    nextMap[chatId] = binding;
  }
  return {
    changed,
    nextMap: changed ? nextMap : source,
    clearedChatIds,
  };
}

export const AI_REPLY_WATERMARK = "\u200B\u2060\u200B";
export const DEFAULT_PEER_AI_SIGNATURE_KEYWORDS =
  "助手自动回复, AI 自动回复, AI 分身, AI代答, AI代发, 来自 AI, 由 AI";

export const larkInboxSettings = defineSettings({
  id: "lark-inbox",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    autoManageListener: z.boolean().default(true),
    region: z.enum(["feishu", "lark"]).default("feishu"),
    larkxDir: z.string().trim().default(""),
    larkxHome: z.string().trim().default(""),
    sessionMode: SessionModeSchema.default("per_chat_background"),
    targetAgentId: z.string().trim().default(""),
    defaultProvider: z.string().trim().default("codex"),
    defaultThinkingOptionId: z.string().trim().default("high"),
    defaultPermissionMode: PermissionModeSchema.default("full-access"),
    defaultWorkspaceCwd: z.string().trim().default(""),
    chatWorkspaces: z.record(z.string(), ChatWorkspaceBindingSchema).default({}),
    triggerDmEnabled: z.boolean().default(true),
    triggerGroupAtOnly: z.boolean().default(true),
    triggerGroupFollowUp: z.boolean().default(true),
    ignoreAtAll: z.boolean().default(true),
    triggerSelfChatEnabled: z.boolean().default(true),
    selfCommandPrefixes: z.string().default("/ai"),
    selfCommandAutoRecall: z.boolean().default(false),
    reactionTriggerEnabled: z.boolean().default(true),
    reactionTriggerEmojis: z.string().default("OneSecond"),
    reactionTriggerDoneEmoji: z.string().trim().default("DONE"),
    includeBots: z.boolean().default(false),
    botAllowSenders: z.string().default(""),
    ignorePeerAiReplies: z.boolean().default(true),
    peerAiMaxRounds: z.number().int().min(0).max(10).default(3),
    peerAiSignatureKeywords: z.string().default(DEFAULT_PEER_AI_SIGNATURE_KEYWORDS),
    debounceSeconds: z.number().min(0).max(120).default(8),
    maxWaitSeconds: z.number().min(0).max(300).default(20),
    sessionIdleResetMinutes: z.number().min(0).max(1440).default(25),
    pendingAutoIgnoreMinutes: z.number().min(0).max(10080).default(120),
    replyMode: ReplyModeSchema.default("direct"),
    replyInTopic: z.boolean().default(true),
    mentionSenderInGroup: z.boolean().default(true),
    replyTone: ReplyToneSchema.default("casual"),
    learnOwnerStyle: z.boolean().default(true),
    replyStylePrompt: z.string().default(""),
    customSystemPrompt: z.string().default(""),
    includeChats: z.string().default(""),
    excludeChats: z.string().default(""),
    includeSenders: z.string().default(""),
    excludeSenders: z.string().default(""),
    triggerKeywords: z.string().default(""),
    myDisplayNames: z.string().default(""),
    dmMode: ChannelHandlingModeSchema.optional(),
    groupMode: ChannelHandlingModeSchema.optional(),
    dmAllowChatIds: z.string().default(""),
    dmExcludeChatIds: z.string().default(""),
    groupAllowChatIds: z.string().default(""),
    groupExcludeChatIds: z.string().default(""),
    autoReplyEnabled: z.boolean().default(false),
    autoReplyMode: AutoReplyModeSchema.default("smart"),
    autoReplyScope: AutoReplyScopeSchema.default("allowlist"),
    autoReplyDmPolicy: AutoReplyChannelPolicySchema.optional(),
    autoReplyGroupPolicy: AutoReplyChannelPolicySchema.optional(),
    autoReplyMinConfidence: z.enum(["high", "medium"]).default("high"),
    autoReplyAllowCollectInfo: z.boolean().default(true),
    autoReplyAllowHandoffAck: z.boolean().default(false),
    autoReplyMaxFollowUps: z.number().int().min(0).max(5).default(2),
    autoReplyChatIds: z.string().default(""),
    autoReplyExcludeChats: z.string().default(""),
    autoReplySenderIds: z.string().default(""),
    autoReplyKeywords: z.string().default(""),
    autoReplySignature: z.string().default("— AI代答"),
    outboundSendSignature: z.string().default("— AI代发"),
    preRouterEnabled: z.boolean().default(true),
    preRouterMode: PreRouterModeSchema.default("active"),
    preRouterEndpoint: z.string().trim().default("http://127.0.0.1:3425/v1"),
    preRouterModel: z.string().trim().default("deepseek-chat"),
    preRouterApiKey: z.string().trim().default(""),
    preRouterTimeoutMs: z.number().int().min(1500).max(120000).default(20000),
  }),
});

export type LarkInboxSettings = z.infer<typeof larkInboxSettings.schema>;

export function channelModeToAutoReplyPolicy(mode: ChannelHandlingMode): AutoReplyChannelPolicy {
  if (mode === "all_auto") return "all";
  if (mode === "allowlist_auto" || mode === "all_allowlist_auto") return "allowlist";
  return "off";
}

export function resolveChannelModes(
  settings: Pick<
    LarkInboxSettings,
    | "dmMode"
    | "groupMode"
    | "triggerDmEnabled"
    | "autoReplyEnabled"
    | "autoReplyScope"
    | "autoReplyDmPolicy"
    | "autoReplyGroupPolicy"
  >,
): { dm: ChannelHandlingMode; group: ChannelHandlingMode } {
  const legacyPolicies =
    settings.autoReplyDmPolicy !== undefined || settings.autoReplyGroupPolicy !== undefined
      ? {
          dm: settings.autoReplyDmPolicy ?? "off",
          group: settings.autoReplyGroupPolicy ?? "off",
        }
      : settings.autoReplyScope === "all"
        ? { dm: "all" as const, group: "all" as const }
        : settings.autoReplyScope === "dm_only"
          ? { dm: "all" as const, group: "off" as const }
          : { dm: "allowlist" as const, group: "allowlist" as const };

  const deriveLegacyMode = (policy: AutoReplyChannelPolicy): ChannelHandlingMode => {
    if (!settings.autoReplyEnabled) return "all_confirm";
    if (policy === "all") return "all_auto";
    if (policy === "allowlist") return "allowlist_auto";
    return "all_confirm";
  };

  const dm: ChannelHandlingMode =
    settings.dmMode ?? (!settings.triggerDmEnabled ? "off" : deriveLegacyMode(legacyPolicies.dm));
  const group: ChannelHandlingMode = settings.groupMode ?? deriveLegacyMode(legacyPolicies.group);
  return { dm, group };
}

export function isAutoReplyActiveForAnyChannel(
  settings: Pick<
    LarkInboxSettings,
    | "dmMode"
    | "groupMode"
    | "triggerDmEnabled"
    | "autoReplyEnabled"
    | "autoReplyScope"
    | "autoReplyDmPolicy"
    | "autoReplyGroupPolicy"
  >,
): boolean {
  const modes = resolveChannelModes(settings);
  return (
    channelModeToAutoReplyPolicy(modes.dm) !== "off" ||
    channelModeToAutoReplyPolicy(modes.group) !== "off"
  );
}

export function buildChannelModePatch(
  dmMode: ChannelHandlingMode,
  groupMode: ChannelHandlingMode,
): Pick<
  LarkInboxSettings,
  "dmMode" | "groupMode" | "triggerDmEnabled" | "autoReplyEnabled" | "autoReplyDmPolicy" | "autoReplyGroupPolicy"
> {
  const dmPolicy = channelModeToAutoReplyPolicy(dmMode);
  const groupPolicy = channelModeToAutoReplyPolicy(groupMode);
  return {
    dmMode,
    groupMode,
    triggerDmEnabled: dmMode !== "off",
    autoReplyEnabled: dmPolicy !== "off" || groupPolicy !== "off",
    autoReplyDmPolicy: dmPolicy,
    autoReplyGroupPolicy: groupPolicy,
  };
}

export function resolveAutoReplyPolicies(
  settings: Pick<
    LarkInboxSettings,
    "autoReplyScope" | "autoReplyDmPolicy" | "autoReplyGroupPolicy"
  > &
    Partial<Pick<LarkInboxSettings, "dmMode" | "groupMode" | "triggerDmEnabled" | "autoReplyEnabled">>,
): { dm: AutoReplyChannelPolicy; group: AutoReplyChannelPolicy } {
  if (settings.dmMode !== undefined || settings.groupMode !== undefined) {
    const modes = resolveChannelModes({
      dmMode: settings.dmMode,
      groupMode: settings.groupMode,
      triggerDmEnabled: settings.triggerDmEnabled ?? true,
      autoReplyEnabled: settings.autoReplyEnabled ?? false,
      autoReplyScope: settings.autoReplyScope,
      autoReplyDmPolicy: settings.autoReplyDmPolicy,
      autoReplyGroupPolicy: settings.autoReplyGroupPolicy,
    });
    return {
      dm: channelModeToAutoReplyPolicy(modes.dm),
      group: channelModeToAutoReplyPolicy(modes.group),
    };
  }
  if (settings.autoReplyDmPolicy !== undefined || settings.autoReplyGroupPolicy !== undefined) {
    return {
      dm: settings.autoReplyDmPolicy ?? "off",
      group: settings.autoReplyGroupPolicy ?? "off",
    };
  }
  if (settings.autoReplyScope === "all") return { dm: "all", group: "all" };
  if (settings.autoReplyScope === "dm_only") return { dm: "all", group: "off" };
  return { dm: "allowlist", group: "allowlist" };
}

function splitIdCsv(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function getChannelAllowChatIds(
  settings: Pick<
    LarkInboxSettings,
    "dmAllowChatIds" | "groupAllowChatIds" | "autoReplyChatIds"
  >,
  channel: "dm" | "group" | "all",
): string[] {
  const merged = new Set<string>();
  if (channel === "dm" || channel === "all") {
    for (const id of splitIdCsv(settings.dmAllowChatIds)) merged.add(id);
  }
  if (channel === "group" || channel === "all") {
    for (const id of splitIdCsv(settings.groupAllowChatIds)) merged.add(id);
  }
  for (const id of splitIdCsv(settings.autoReplyChatIds)) merged.add(id);
  return [...merged];
}

export function getChannelExcludeChatIds(
  settings: Pick<
    LarkInboxSettings,
    "dmExcludeChatIds" | "groupExcludeChatIds" | "autoReplyExcludeChats"
  >,
  channel: "dm" | "group" | "all",
): string[] {
  const merged = new Set<string>();
  if (channel === "dm" || channel === "all") {
    for (const id of splitIdCsv(settings.dmExcludeChatIds)) merged.add(id);
  }
  if (channel === "group" || channel === "all") {
    for (const id of splitIdCsv(settings.groupExcludeChatIds)) merged.add(id);
  }
  for (const id of splitIdCsv(settings.autoReplyExcludeChats)) merged.add(id);
  return [...merged];
}

export function mergeAutoAllowedGroupChatIds(
  settings: Pick<
    LarkInboxSettings,
    "groupAllowChatIds" | "groupExcludeChatIds" | "excludeChats" | "autoReplyExcludeChats"
  >,
  extraGroupIds: readonly string[] | ReadonlySet<string>,
): { changed: boolean; nextCsv: string; addedIds: string[] } {
  const existing = splitIdCsv(settings.groupAllowChatIds);
  const existingSet = new Set(existing);
  const excludedSet = new Set([
    ...splitIdCsv(settings.excludeChats),
    ...splitIdCsv(settings.groupExcludeChatIds),
    ...splitIdCsv(settings.autoReplyExcludeChats),
  ]);
  const addedIds: string[] = [];
  for (const raw of extraGroupIds) {
    const id = (raw ?? "").trim();
    if (!id || existingSet.has(id) || excludedSet.has(id)) continue;
    existingSet.add(id);
    existing.push(id);
    addedIds.push(id);
  }
  return {
    changed: addedIds.length > 0,
    nextCsv: existing.join(", "),
    addedIds,
  };
}

export const IncomingMessageSchema = z.object({
  msgId: z.string(),
  senderId: z.string(),
  senderName: z.string(),
  content: z.string(),
  timestamp: z.number(),
  atMe: z.boolean(),
});
export type IncomingMessage = z.infer<typeof IncomingMessageSchema>;

export const DraftItemSchema = z.object({
  id: z.string(),
  groupKey: z.string(),
  status: DraftStatusSchema,
  chatId: z.string(),
  chatName: z.string(),
  chatType: ChatTypeSchema,
  anchor: z.string(),
  latestMsgId: z.string(),
  replyMode: ReplyModeSchema,
  messages: z.array(IncomingMessageSchema),
  draftText: z.string(),
  markdown: z.boolean().optional(),
  images: z.array(z.string()).optional(),
  files: z.array(z.string()).optional(),
  forwardMsgIds: z.array(z.string()).optional(),
  forwardMerge: z.boolean().optional(),
  reasoning: z.string(),
  suggestedAction: SuggestedActionSchema,
  reactionType: LarkReactionTypeSchema.optional(),
  decision: ReplyDecisionSchema.optional(),
  confidence: ReplyConfidenceSchema.optional(),
  handoffSummary: z.string().optional(),
  needsOwnerFollowUp: z.boolean().optional(),
  originAgentId: z.string().optional(),
  isOutboundInquiry: z.boolean().optional(),
  isSelfCommand: z.boolean().optional(),
  agentId: z.string(),
  autoReplied: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  resolvedAt: z.number().nullable(),
  sentResult: z.string().nullable(),
  version: z.number(),
});
export type DraftItem = z.infer<typeof DraftItemSchema>;

export const ListenerStateSchema = z.enum([
  "running",
  "external",
  "stopped",
  "unauthenticated",
  "missing_larkx",
  "error",
]);
export type ListenerState = z.infer<typeof ListenerStateSchema>;

export const BridgeStatusSchema = z.object({
  enabled: z.boolean(),
  listenerState: ListenerStateSchema,
  listenerDetail: z.string(),
  authenticated: z.boolean(),
  accountName: z.string(),
  userId: z.string(),
  region: z.string(),
  larkxDir: z.string(),
  larkxHome: z.string(),
  dbExists: z.boolean(),
  lastCursorId: z.number(),
  bufferedGroups: z.number(),
  sessionMode: SessionModeSchema,
  activeChatSessions: z.number(),
  targetAgentId: z.string(),
  lastPollAt: z.number().nullable(),
  lastError: z.string().nullable(),
  pendingCount: z.number(),
});
export type BridgeStatus = z.infer<typeof BridgeStatusSchema>;

export const ActiveInquirySummarySchema = z.object({
  id: z.string(),
  originAgentId: z.string(),
  chatId: z.string(),
  chatName: z.string(),
  questionText: z.string(),
  topicText: z.string().optional(),
  strictReplyMatch: z.boolean().optional(),
  createdAt: z.number(),
  expiresAt: z.number(),
  replyCount: z.number(),
});
export type ActiveInquirySummary = z.infer<typeof ActiveInquirySummarySchema>;

export const InboxSnapshotSchema = z.object({
  drafts: z.array(DraftItemSchema),
  activeInquiries: z.array(ActiveInquirySummarySchema).default([]),
  staleBoundAgentIds: z.array(z.string()).default([]),
  autoAllowedGroupChatIds: z.array(z.string()).default([]),
  status: BridgeStatusSchema,
});
export type InboxSnapshot = z.infer<typeof InboxSnapshotSchema>;

export const inboxWatch = defineSubscription({
  name: "inbox.watch",
  input: z.object({}),
  event: InboxSnapshotSchema,
});

export const getSnapshotRpc = defineRpc({
  name: "inbox.snapshot",
  input: z.object({}),
  output: InboxSnapshotSchema,
});

export const approveDraftRpc = defineRpc({
  name: "draft.approve",
  input: z.object({
    id: z.string().min(1),
    draftText: z.string().default(""),
    replyMode: ReplyModeSchema.optional(),
    mentionSender: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    draft: DraftItemSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const reactDraftRpc = defineRpc({
  name: "draft.react",
  input: z.object({
    id: z.string().min(1),
    reactionType: LarkReactionTypeSchema,
    msgId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    draft: DraftItemSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const ignoreDraftRpc = defineRpc({
  name: "draft.ignore",
  input: z.object({
    id: z.string().min(1),
    reason: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    draft: DraftItemSchema.nullable(),
  }),
});

export const reviseDraftRpc = defineRpc({
  name: "draft.revise",
  input: z.object({
    id: z.string().min(1),
    instruction: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
  }),
});

export const deleteDraftRpc = defineRpc({
  name: "draft.delete",
  input: z.object({
    id: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const controlListenerRpc = defineRpc({
  name: "bridge.control",
  input: z.object({
    action: z.enum(["start_listener", "stop_listener", "restart_listener", "poll_now", "reset_cursor"]),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    status: BridgeStatusSchema,
  }),
});

export const ensureAgentRpc = defineRpc({
  name: "agent.ensure",
  input: z.object({
    provider: z.string().optional(),
    cwd: z.string().optional(),
    forceNew: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string().nullable(),
    provider: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export const listProviderModelsRpc = defineRpc({
  name: "provider.models",
  input: z.object({}),
  output: z.object({
    providers: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        models: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            isDefault: z.boolean(),
          }),
        ),
      }),
    ),
  }),
});

export const PaseoAgentOptionSchema = z.object({
  id: z.string(),
  title: z.string(),
  provider: z.string(),
  cwd: z.string(),
  status: z.string(),
});
export type PaseoAgentOption = z.infer<typeof PaseoAgentOptionSchema>;

export const listAgentsRpc = defineRpc({
  name: "agent.list",
  input: z.object({}),
  output: z.object({
    agents: z.array(PaseoAgentOptionSchema),
  }),
});

export const checkAuthRpc = defineRpc({
  name: "lark.auth_check",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    authenticated: z.boolean(),
    output: z.string(),
    status: BridgeStatusSchema,
  }),
});

export const ChatHistoryQuotedMessageSchema = z.object({
  msgId: z.string(),
  senderId: z.string(),
  senderName: z.string(),
  direction: z.enum(["in", "out"]),
  content: z.string(),
  createTime: z.number(),
});

export const ChatHistoryMessageSchema = z.object({
  id: z.number(),
  msgId: z.string(),
  senderId: z.string(),
  senderName: z.string(),
  direction: z.enum(["in", "out"]),
  content: z.string(),
  createTime: z.number(),
  anchor: z.string(),
  parentId: z.string().optional(),
  quotedMessage: ChatHistoryQuotedMessageSchema.optional(),
  msgType: z.number(),
  isAgentSent: z.boolean(),
  atMe: z.boolean(),
});
export type ChatHistoryMessage = z.infer<typeof ChatHistoryMessageSchema>;

export const getChatMessagesRpc = defineRpc({
  name: "chat.messages",
  input: z.object({
    chatId: z.string().min(1),
    limit: z.number().int().min(1).max(100).default(35),
    beforeCreateTime: z.number().int().optional(),
    beforeId: z.number().int().positive().optional(),
  }),
  output: z.object({
    chatId: z.string(),
    hasMore: z.boolean(),
    messages: z.array(ChatHistoryMessageSchema),
  }),
});

export const EntitySearchItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  subtitle: z.string(),
  badge: z.string(),
  source: z.enum(["local", "online"]),
});
export type EntitySearchItem = z.infer<typeof EntitySearchItemSchema>;

export const searchEntitiesRpc = defineRpc({
  name: "entity.search",
  input: z.object({
    kind: z.enum(["chat", "sender"]),
    chatTypeFilter: z.enum(["all", "p2p", "group"]).default("all"),
    query: z.string().default(""),
    online: z.boolean().default(false),
    limit: z.number().int().min(1).max(60).default(30),
    resolveIds: z.array(z.string()).default([]),
  }),
  output: z.object({
    items: z.array(EntitySearchItemSchema),
    resolvedLabels: z.record(z.string(), z.string()),
    onlineError: z.string().nullable(),
  }),
});

export const PaseoWorkspaceOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  cwd: z.string(),
  branch: z.string(),
  status: z.string(),
});
export type PaseoWorkspaceOption = z.infer<typeof PaseoWorkspaceOptionSchema>;

export const listWorkspacesRpc = defineRpc({
  name: "workspace.list",
  input: z.object({}),
  output: z.object({
    workspaces: z.array(PaseoWorkspaceOptionSchema),
  }),
});

export const PaseoProjectOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  cwd: z.string(),
  kind: z.string(),
});
export type PaseoProjectOption = z.infer<typeof PaseoProjectOptionSchema>;

export const listProjectsRpc = defineRpc({
  name: "project.list",
  input: z.object({}),
  output: z.object({
    projects: z.array(PaseoProjectOptionSchema),
  }),
});

export const untrackInquiryRpc = defineRpc({
  name: "inquiry.untrack",
  input: z.object({
    chatId: z.string().min(1),
    inquiryId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    removedCount: z.number(),
  }),
});

export const promoteSessionRpc = defineRpc({
  name: "chat.promote_foreground",
  input: z.object({
    chatId: z.string().min(1),
    chatName: z.string().optional(),
    sourceAgentId: z.string().optional(),
    title: z.string().optional(),
    bindChat: z.boolean().default(false),
    cwd: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    agentId: z.string().nullable(),
    title: z.string().nullable(),
    cwd: z.string().nullable(),
    workspaceId: z.string().nullable(),
    bound: z.boolean(),
    archivedSource: z.boolean(),
    error: z.string().nullable(),
  }),
});

export const TokenStatsBucketSchema = z.object({
  agents: z.number(),
  turns: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  costUsd: z.number(),
  sharePercent: z.number(),
  costSharePercent: z.number(),
});
export type TokenStatsBucket = z.infer<typeof TokenStatsBucketSchema>;

export const TokenStatsDailySchema = z.object({
  date: z.string(),
  turns: z.number(),
  steps: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  costUsd: z.number(),
  routingCostUsd: z.number(),
  replyCostUsd: z.number(),
});

export const TokenStatsModelSchema = z.object({
  model: z.string(),
  pricingTier: z.string(),
  inputRatePer1M: z.number(),
  cachedRatePer1M: z.number(),
  outputRatePer1M: z.number(),
  steps: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  costUsd: z.number(),
});

export const TokenStatsChatSchema = z.object({
  chatId: z.string(),
  chatName: z.string(),
  chatType: z.string(),
  agents: z.number(),
  turns: z.number(),
  steps: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  costUsd: z.number(),
});

export const TokenStatsPhaseSchema = z.object({
  calls: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  costUsd: z.number(),
  tokenSharePercent: z.number(),
  costSharePercent: z.number(),
});

export const TokenStatsReportSchema = z.object({
  generatedAt: z.number(),
  usdToCnyRate: z.number(),
  agentsTotal: z.number(),
  agentsCounted: z.number(),
  agentsMissing: z.number(),
  otherAgentsCounted: z.number(),
  turns: z.number(),
  steps: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  totalCostUsd: z.number(),
  avgTokensPerTurn: z.number(),
  avgCostUsdPerTurn: z.number(),
  allPaseoTokens: z.number(),
  allPaseoCostUsd: z.number(),
  shareOfPaseoPercent: z.number(),
  costShareOfPaseoPercent: z.number(),
  phaseBreakdown: z.object({
    preRouter: TokenStatsPhaseSchema,
    wastedTriage: TokenStatsPhaseSchema,
    routingTotal: TokenStatsPhaseSchema,
    actualReply: TokenStatsPhaseSchema,
  }),
  outcomeBreakdown: z.object({
    everSent: TokenStatsBucketSchema,
    ignoredOnly: TokenStatsBucketSchema,
    noDraftRecord: TokenStatsBucketSchema,
  }),
  chatTypeBreakdown: z.object({
    p2p: TokenStatsBucketSchema,
    group: TokenStatsBucketSchema,
    unknown: TokenStatsBucketSchema,
  }),
  draftSummary: z.object({
    total: z.number(),
    sent: z.number(),
    ignored: z.number(),
    autoReplied: z.number(),
    groupTotal: z.number(),
    groupIgnored: z.number(),
  }),
  daily: z.array(TokenStatsDailySchema),
  byModel: z.array(TokenStatsModelSchema),
  topChats: z.array(TokenStatsChatSchema),
});
export type TokenStatsReport = z.infer<typeof TokenStatsReportSchema>;

export const getTokenStatsRpc = defineRpc({
  name: "stats.tokens",
  input: z.object({
    forceRefresh: z.boolean().default(false),
  }),
  output: TokenStatsReportSchema,
});
