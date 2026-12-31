import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  formatReactionLabel,
  getChatMessagesRpc,
  QUICK_LARK_REACTIONS,
  type ActiveInquirySummary,
  type ChatHistoryMessage,
  type ChatWorkspaceBinding,
  type DraftItem,
  type LarkReactionType,
  type ReplyMode,
} from "../shared/contracts";
import {
  cleanMessageText,
  formatFullTime,
  getAvatarInitial,
  getAvatarTone,
  splitMentionSegments,
  type FeishuPalette,
} from "./feishu-theme";

export interface ConversationGroup {
  chatId: string;
  chatName: string;
  chatType: DraftItem["chatType"];
  drafts: DraftItem[];
  processingDrafts: DraftItem[];
  pendingDrafts: DraftItem[];
  latestDraft: DraftItem;
  latestUpdatedAt: number;
  previewText: string;
}

function chatTypeLabel(chatType: DraftItem["chatType"]): string {
  if (chatType === "p2p") return "私聊";
  if (chatType === "group") return "群聊";
  if (chatType === "topic_group") return "话题群";
  return "会话";
}

function replyModeLabel(mode: ReplyMode): string {
  if (mode === "quote") return "引用原消息";
  if (mode === "thread") return "回复到话题";
  return "直接回复";
}

function decisionLabel(
  draft: Pick<DraftItem, "decision" | "confidence" | "suggestedAction" | "reactionType">,
): string | null {
  if (draft.decision === "auto_answer") {
    return draft.confidence === "high"
      ? "高置信直答"
      : draft.confidence === "medium"
        ? "中置信拟答"
        : "低置信拟答";
  }
  if (draft.decision === "react_only" || draft.suggestedAction === "react") {
    return `建议贴表情 ${formatReactionLabel(draft.reactionType)}`;
  }
  if (draft.decision === "collect_info") return "前置收集信息";
  if (draft.decision === "handoff_ack") return "转达真人兜底";
  if (draft.decision === "need_human") return "需主人确认";
  if (draft.decision === "ignore" || draft.suggestedAction === "ignore") return "AI 建议忽略";
  return null;
}

function MentionText({
  text,
  baseColor,
  mentionColor,
  numberOfLines,
  fontSize = 13.5,
  lineHeight = 20,
}: {
  text: string;
  baseColor: string;
  mentionColor: string;
  numberOfLines?: number;
  fontSize?: number;
  lineHeight?: number;
}) {
  const segments = useMemo(() => splitMentionSegments(text), [text]);
  return (
    <Text
      numberOfLines={numberOfLines}
      ellipsizeMode="tail"
      style={{ fontSize, lineHeight, color: baseColor }}
    >
      {segments.map((seg, idx) =>
        seg.isMention ? (
          <Text key={idx} style={{ color: mentionColor, fontWeight: "600" }}>
            {seg.text}
          </Text>
        ) : (
          <Text key={idx}>{seg.text}</Text>
        ),
      )}
    </Text>
  );
}

interface ChatPaneProps {
  conversation: ConversationGroup;
  theme: PluginScreenProps["theme"];
  palette: FeishuPalette;
  compact: boolean;
  defaultMentionSender: boolean;
  autoReplyActive?: boolean;
  workspaceBinding?: ChatWorkspaceBinding | null;
  activeInquiries?: ActiveInquirySummary[];
  initialDraftId?: string;
  onBack?(): void;
  onApprove(id: string, text: string, replyMode: ReplyMode, mentionSender: boolean): Promise<void>;
  onReact?(id: string, reactionType: LarkReactionType, msgId?: string): Promise<void>;
  onIgnore(id: string): Promise<void>;
  onBlockSender(draft: DraftItem): Promise<void>;
  onRevise(id: string, instruction: string): Promise<void>;
  onDelete(id: string): Promise<void>;
  onToggleAutoReply?(): Promise<void>;
  onOpenWorkspacePicker?(): void;
  onPromoteToForeground?(): void;
  onUntrackInquiries?(): Promise<void>;
  onOpenAgent?(agentId: string): void;
}

export function ChatPane({
  conversation,
  theme,
  palette,
  compact,
  defaultMentionSender,
  autoReplyActive = false,
  workspaceBinding = null,
  activeInquiries = [],
  initialDraftId,
  onBack,
  onApprove,
  onReact,
  onIgnore,
  onBlockSender,
  onRevise,
  onDelete,
  onToggleAutoReply,
  onOpenWorkspacePicker,
  onPromoteToForeground,
  onUntrackInquiries,
  onOpenAgent,
}: ChatPaneProps) {
  const toast = useToast();
  const fetchChatMessages = useRpc(getChatMessagesRpc);
  const scrollRef = useRef<{ scrollToEnd?: (opts?: { animated?: boolean }) => void } | null>(null);

  const [history, setHistory] = useState<ChatHistoryMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const pendingDrafts = conversation.pendingDrafts;
  const [selectedDraftId, setSelectedDraftId] = useState<string>(() => {
    if (initialDraftId && pendingDrafts.some((d) => d.id === initialDraftId)) {
      return initialDraftId;
    }
    return pendingDrafts[0]?.id ?? "";
  });

  useEffect(() => {
    if (initialDraftId && pendingDrafts.some((d) => d.id === initialDraftId)) {
      setSelectedDraftId(initialDraftId);
      return;
    }
    if (!pendingDrafts.some((d) => d.id === selectedDraftId)) {
      setSelectedDraftId(pendingDrafts[0]?.id ?? "");
    }
  }, [conversation.chatId, initialDraftId, pendingDrafts, selectedDraftId]);

  const activeDraft = useMemo(
    () => pendingDrafts.find((d) => d.id === selectedDraftId) ?? pendingDrafts[0] ?? null,
    [pendingDrafts, selectedDraftId],
  );
  const activeProcessingDraft = conversation.processingDrafts[0] ?? null;
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!activeProcessingDraft) {
      setElapsedSec(0);
      return;
    }
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - activeProcessingDraft.createdAt) / 1000)));
    };
    update();
    const timer = setInterval(update, 2000);
    return () => clearInterval(timer);
  }, [activeProcessingDraft]);

  const [draftText, setDraftText] = useState(activeDraft?.draftText ?? "");
  const [replyMode, setReplyMode] = useState<ReplyMode>(activeDraft?.replyMode ?? "quote");
  const [mentionSender, setMentionSender] = useState<boolean>(
    conversation.chatType !== "p2p" && defaultMentionSender,
  );
  const [seenDraftKey, setSeenDraftKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [revising, setRevising] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [dockCollapsed, setDockCollapsed] = useState(false);

  useEffect(() => {
    setQuoteExpanded(false);
    setDockCollapsed(false);
  }, [conversation.chatId, activeDraft?.id]);

  useEffect(() => {
    if (!activeDraft) {
      setSeenDraftKey("");
      return;
    }
    const key = `${activeDraft.id}:${activeDraft.version}`;
    if (key !== seenDraftKey) {
      setDraftText(activeDraft.draftText);
      setReplyMode(activeDraft.replyMode);
      setMentionSender(activeDraft.chatType !== "p2p" && defaultMentionSender);
      setSeenDraftKey(key);
      setRevising(false);
      setInstruction("");
    }
  }, [activeDraft, defaultMentionSender, seenDraftKey]);

  const loadLatestMessages = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await fetchChatMessages({ chatId: conversation.chatId, limit: 35 });
      setHistory(res.messages);
      setHasMore(res.hasMore);
      setTimeout(() => {
        scrollRef.current?.scrollToEnd?.({ animated: false });
      }, 60);
    } catch {
      setHistory([]);
      setHasMore(false);
    } finally {
      setLoadingHistory(false);
    }
  }, [conversation.chatId, fetchChatMessages]);

  useEffect(() => {
    void loadLatestMessages();
  }, [loadLatestMessages, conversation.latestUpdatedAt]);

  const loadOlderMessages = useCallback(async () => {
    if (!hasMore || loadingOlder || history.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldest = history[0];
      const res = await fetchChatMessages({
        chatId: conversation.chatId,
        limit: 30,
        beforeCreateTime: oldest.createTime,
        beforeId: oldest.id,
      });
      setHistory((prev) => [...res.messages, ...prev]);
      setHasMore(res.hasMore);
    } finally {
      setLoadingOlder(false);
    }
  }, [conversation.chatId, fetchChatMessages, hasMore, history, loadingOlder]);

  // Fallback messages if local DB hasn't synced rows for this chat
  const displayMessages: ChatHistoryMessage[] = useMemo(() => {
    if (history.length > 0) return history;
    const fromDraft = activeDraft?.messages ?? conversation.latestDraft.messages;
    return fromDraft.map((m, idx) => ({
      id: idx + 1,
      msgId: m.msgId,
      senderId: m.senderId,
      senderName: m.senderName,
      direction: "in",
      content: m.content,
      createTime: m.timestamp,
      anchor: activeDraft?.anchor ?? "",
      msgType: 4,
      isAgentSent: false,
      atMe: m.atMe,
    }));
  }, [history, activeDraft, conversation.latestDraft]);

  const avatarTone = useMemo(
    () => getAvatarTone(conversation.chatId || conversation.chatName, palette.isDark),
    [conversation.chatId, conversation.chatName, palette.isDark],
  );

  const lastSenderName =
    activeDraft?.messages[activeDraft.messages.length - 1]?.senderName ||
    (conversation.chatType === "p2p" ? conversation.chatName : "");

  const targetMsgIds = useMemo(() => {
    const ids = new Set<string>();
    if (!activeDraft) return ids;
    for (const m of activeDraft.messages) {
      if (m.msgId) ids.add(m.msgId);
    }
    if (activeDraft.latestMsgId) ids.add(activeDraft.latestMsgId);
    return ids;
  }, [activeDraft]);

  const targetMessages = useMemo(() => {
    if (!activeDraft) return [];
    if (activeDraft.messages.length > 0) return activeDraft.messages;
    if (activeDraft.latestMsgId) {
      const matched = displayMessages.find((m) => m.msgId === activeDraft.latestMsgId);
      if (matched) {
        return [
          {
            msgId: matched.msgId,
            senderId: matched.senderId,
            senderName: matched.senderName,
            content: matched.content,
            timestamp: matched.createTime,
            atMe: matched.atMe,
          },
        ];
      }
    }
    return [];
  }, [activeDraft, displayMessages]);

  const activeHasAttachments = Boolean(
    activeDraft &&
      ((activeDraft.images && activeDraft.images.length > 0) ||
        (activeDraft.files && activeDraft.files.length > 0) ||
        (activeDraft.forwardMsgIds && activeDraft.forwardMsgIds.length > 0)),
  );

  const handleSend = async () => {
    if (!activeDraft || (!draftText.trim() && !activeHasAttachments) || busy) return;
    setBusy(true);
    try {
      await onApprove(activeDraft.id, draftText.trim(), replyMode, mentionSender);
      setTimeout(() => void loadLatestMessages(), 700);
    } finally {
      setBusy(false);
    }
  };

  const handleReact = async (reactionType: LarkReactionType) => {
    if (!activeDraft || !onReact || busy) return;
    setBusy(true);
    try {
      await onReact(activeDraft.id, reactionType, activeDraft.latestMsgId || undefined);
    } finally {
      setBusy(false);
    }
  };

  const handleIgnore = async () => {
    if (!activeDraft || busy) return;
    setBusy(true);
    try {
      await onIgnore(activeDraft.id);
    } finally {
      setBusy(false);
    }
  };

  const handleBlock = async () => {
    const target = activeDraft ?? conversation.latestDraft;
    if (!target || busy) return;
    setBusy(true);
    try {
      await onBlockSender(target);
    } finally {
      setBusy(false);
    }
  };

  const handleReviseSubmit = async () => {
    if (!activeDraft || !instruction.trim() || busy) return;
    setBusy(true);
    try {
      await onRevise(activeDraft.id, instruction.trim());
      setInstruction("");
      setRevising(false);
    } finally {
      setBusy(false);
    }
  };

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          flex: 1,
          backgroundColor: palette.chatCanvasBg,
        },
        header: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: compact ? 12 : 18,
          paddingVertical: 11,
          backgroundColor: theme.colors.surface0,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        },
        headerLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          flex: 1,
          minWidth: 0,
        },
        backBtn: {
          padding: 6,
          borderRadius: 8,
          backgroundColor: theme.colors.surface1,
        },
        avatar: {
          width: 34,
          height: 34,
          borderRadius: 17,
          backgroundColor: avatarTone.bg,
          alignItems: "center",
          justifyContent: "center",
        },
        avatarText: {
          color: avatarTone.text,
          fontSize: 14,
          fontWeight: "700",
        },
        titleBlock: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        titleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
        },
        chatTitle: {
          fontSize: 15,
          fontWeight: "600",
          color: theme.colors.foreground,
          flexShrink: 1,
        },
        typePill: {
          paddingHorizontal: 7,
          paddingVertical: 1,
          borderRadius: 6,
          backgroundColor: palette.feishuBlueSoft,
        },
        typePillText: {
          fontSize: 11,
          fontWeight: "600",
          color: palette.feishuBlue,
        },
        subMeta: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        headerActions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        iconBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 9,
          paddingVertical: 6,
          borderRadius: 7,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        iconBtnText: {
          fontSize: 12,
          color: theme.colors.foreground,
          fontWeight: "500",
        },
        trackingBanner: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: compact ? 12 : 18,
          paddingVertical: 8,
          backgroundColor: palette.warnBg,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          flexWrap: "wrap",
        },
        trackingInfo: {
          flex: 1,
          minWidth: 180,
          gap: 2,
        },
        trackingTitle: {
          fontSize: 12,
          fontWeight: "600",
          color: palette.warnText,
        },
        trackingSub: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
        },
        messagesScroll: {
          flex: 1,
        },
        messagesContent: {
          paddingHorizontal: compact ? 12 : 20,
          paddingVertical: 14,
          gap: 10,
        },
        loadMoreBtn: {
          alignSelf: "center",
          paddingHorizontal: 12,
          paddingVertical: 5,
          borderRadius: 999,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
          marginBottom: 4,
        },
        loadMoreText: {
          fontSize: 12,
          color: palette.feishuBlue,
          fontWeight: "500",
        },
        timeDivider: {
          alignSelf: "center",
          paddingHorizontal: 10,
          paddingVertical: 3,
          borderRadius: 999,
          backgroundColor: theme.colors.surface1,
          marginVertical: 4,
        },
        timeDividerText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        msgRowIn: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          maxWidth: "84%",
          alignSelf: "flex-start",
        },
        msgRowOut: {
          flexDirection: "row",
          alignItems: "flex-end",
          justifyContent: "flex-end",
          maxWidth: "84%",
          alignSelf: "flex-end",
        },
        msgMiniAvatar: {
          width: 28,
          height: 28,
          borderRadius: 14,
          alignItems: "center",
          justifyContent: "center",
          marginTop: 2,
        },
        msgMiniAvatarText: {
          fontSize: 12,
          fontWeight: "600",
        },
        msgCol: {
          gap: 3,
          flexShrink: 1,
        },
        msgSenderRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        msgSenderName: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          fontWeight: "500",
        },
        atMeBadge: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 4,
          backgroundColor: palette.feishuBlueSoft,
        },
        atMeText: {
          fontSize: 10,
          fontWeight: "700",
          color: palette.feishuBlue,
        },
        aiTag: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 4,
          backgroundColor: palette.aiBadgeBg,
          alignSelf: "flex-end",
        },
        aiTagText: {
          fontSize: 10,
          fontWeight: "600",
          color: palette.aiBadgeText,
        },
        bubbleIn: {
          backgroundColor: palette.inBubbleBg,
          borderWidth: 1,
          borderColor: palette.inBubbleBorder,
          borderRadius: 12,
          borderTopLeftRadius: 4,
          paddingHorizontal: 12,
          paddingVertical: 9,
        },
        bubbleInTarget: {
          backgroundColor: palette.feishuBlueSoft,
          borderWidth: 1.5,
          borderColor: palette.feishuBlue,
          borderRadius: 12,
          borderTopLeftRadius: 4,
          paddingHorizontal: 12,
          paddingVertical: 9,
        },
        bubbleOut: {
          backgroundColor: palette.myBubbleBg,
          borderWidth: 1,
          borderColor: palette.myBubbleBorder,
          borderRadius: 12,
          borderTopRightRadius: 4,
          paddingHorizontal: 12,
          paddingVertical: 9,
        },
        bubbleOutTarget: {
          backgroundColor: palette.myBubbleBg,
          borderWidth: 1.5,
          borderColor: palette.feishuBlue,
          borderRadius: 12,
          borderTopRightRadius: 4,
          paddingHorizontal: 12,
          paddingVertical: 9,
        },
        targetBadge: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 4,
          backgroundColor: palette.feishuBlue,
        },
        targetBadgeText: {
          fontSize: 10,
          fontWeight: "700",
          color: "#FFFFFF",
        },
        quoteRefBox: {
          borderLeftWidth: 3,
          borderLeftColor: palette.feishuBlue,
          backgroundColor: palette.feishuBlueSoft,
          borderRadius: 6,
          paddingHorizontal: 10,
          paddingVertical: 7,
          gap: 4,
        },
        quoteRefHeaderRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        quoteRefHeader: {
          fontSize: 11.5,
          fontWeight: "600",
          color: palette.feishuBlue,
          flexShrink: 1,
        },
        quoteExpandLink: {
          fontSize: 11.5,
          fontWeight: "600",
          color: palette.feishuBlue,
        },
        quoteRefLine: {
          gap: 2,
        },
        dock: {
          backgroundColor: palette.draftDockBg,
          borderTopWidth: 1,
          borderTopColor: palette.draftDockBorder,
          maxHeight: compact ? "64%" : "55%",
          flexShrink: 0,
        },
        dockScroll: {
          flexGrow: 0,
          flexShrink: 1,
        },
        dockHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: compact ? 12 : 16,
          paddingVertical: 9,
          backgroundColor: palette.draftDockHeaderBg,
          borderBottomWidth: 1,
          borderBottomColor: palette.draftDockBorder,
          flexWrap: "wrap",
        },
        dockHeaderRight: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        dockToggleBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 6,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        dockToggleText: {
          fontSize: 11.5,
          fontWeight: "500",
          color: theme.colors.foregroundMuted,
        },
        dockHeaderLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        },
        dockTitle: {
          fontSize: 13,
          fontWeight: "700",
          color: palette.feishuBlue,
        },
        warnPill: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: palette.warnBg,
        },
        warnPillText: {
          fontSize: 11,
          fontWeight: "600",
          color: palette.warnText,
        },
        dockBody: {
          paddingHorizontal: compact ? 12 : 16,
          paddingVertical: 12,
          gap: 10,
        },
        reasoningBox: {
          backgroundColor: theme.colors.surface0,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        reasoningText: {
          fontSize: 12,
          lineHeight: 17,
          color: theme.colors.foregroundMuted,
        },
        chipRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "wrap",
        },
        chip: {
          paddingHorizontal: 10,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        chipActive: {
          paddingHorizontal: 10,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: palette.feishuBlueBorder,
          backgroundColor: palette.feishuBlueSoft,
        },
        chipText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
        },
        chipTextActive: {
          fontSize: 12,
          color: palette.feishuBlue,
          fontWeight: "600",
        },
        draftInput: {
          minHeight: 72,
          maxHeight: 170,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 12,
          paddingVertical: 9,
          fontSize: 13.5,
          lineHeight: 20,
          textAlignVertical: "top",
        },
        reviseInput: {
          minHeight: 38,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          paddingVertical: 7,
          fontSize: 13,
        },
        actionBar: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        },
        actionGroup: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        },
        primaryBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 16,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: palette.feishuBlue,
        },
        primaryBtnText: {
          color: "#FFFFFF",
          fontSize: 13,
          fontWeight: "600",
        },
        secondaryBtn: {
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        secondaryBtnText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "500",
        },
        dangerBtn: {
          paddingHorizontal: 11,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: palette.dangerText,
          backgroundColor: palette.dangerBg,
        },
        dangerBtnText: {
          color: palette.dangerText,
          fontSize: 12.5,
          fontWeight: "500",
        },
        errorText: {
          fontSize: 12,
          color: palette.dangerText,
        },
        resolvedDock: {
          paddingHorizontal: compact ? 12 : 16,
          paddingVertical: 12,
          backgroundColor: theme.colors.surface0,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          gap: 8,
        },
        resolvedRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        },
        statusPillSuccess: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          backgroundColor: palette.successBg,
        },
        statusPillSuccessText: {
          fontSize: 12,
          fontWeight: "600",
          color: palette.successText,
        },
        statusPillMuted: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          backgroundColor: theme.colors.surface1,
        },
        statusPillMutedText: {
          fontSize: 12,
          fontWeight: "500",
          color: theme.colors.foregroundMuted,
        },
      }),
    [theme, palette, compact, avatarTone],
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          {compact && onBack ? (
            <Pressable onPress={onBack} style={styles.backBtn}>
              <Icon name="ChevronLeft" size={16} color={theme.colors.foreground} />
            </Pressable>
          ) : null}
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{getAvatarInitial(conversation.chatName)}</Text>
          </View>
          <View style={styles.titleBlock}>
            <View style={styles.titleRow}>
              <Text style={styles.chatTitle} numberOfLines={1}>
                {conversation.chatName}
              </Text>
              <View style={styles.typePill}>
                <Text style={styles.typePillText}>{chatTypeLabel(conversation.chatType)}</Text>
              </View>
            </View>
            <Pressable
              onPress={() => {
                void copyText(conversation.chatId).then(() =>
                  toast.show(`已复制会话 ID: ${conversation.chatId}`, { variant: "success" }),
                );
              }}
            >
              <Text style={styles.subMeta} numberOfLines={1}>
                ID: {conversation.chatId}（点击复制）
              </Text>
            </Pressable>
          </View>
        </View>

        <View style={styles.headerActions}>
          {onOpenWorkspacePicker ? (() => {
            const hasBinding = Boolean(
              workspaceBinding?.workspaceId || workspaceBinding?.agentId || workspaceBinding?.cwd,
            );
            return (
            <Pressable
              onPress={onOpenWorkspacePicker}
              style={[
                styles.iconBtn,
                hasBinding && {
                  borderColor: palette.feishuBlueBorder,
                  backgroundColor: palette.feishuBlueSoft,
                },
              ]}
            >
              <Icon
                name={workspaceBinding?.agentId ? "Bot" : "FolderGit2"}
                size={13}
                color={hasBinding ? palette.feishuBlue : theme.colors.foregroundMuted}
              />
              {!compact ? (
                <Text
                  style={[
                    styles.iconBtnText,
                    hasBinding && {
                      color: palette.feishuBlue,
                      fontWeight: "600",
                    },
                  ]}
                  numberOfLines={1}
                >
                  {workspaceBinding?.label ||
                    (workspaceBinding?.cwd
                      ? workspaceBinding.cwd.split("/").filter(Boolean).pop()
                      : null) ||
                    "工作区"}
                </Text>
              ) : null}
            </Pressable>
            );
          })() : null}
          {onToggleAutoReply ? (
            <Pressable
              onPress={() => void onToggleAutoReply()}
              style={[
                styles.iconBtn,
                autoReplyActive && {
                  borderColor: palette.feishuBlueBorder,
                  backgroundColor: palette.feishuBlueSoft,
                },
              ]}
            >
              <Icon
                name="Zap"
                size={13}
                color={autoReplyActive ? palette.feishuBlue : theme.colors.foregroundMuted}
              />
              {!compact ? (
                <Text
                  style={[
                    styles.iconBtnText,
                    autoReplyActive && { color: palette.feishuBlue, fontWeight: "600" },
                  ]}
                >
                  {autoReplyActive ? "免确认开" : "免确认"}
                </Text>
              ) : null}
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => void loadLatestMessages()}
            disabled={loadingHistory}
            style={styles.iconBtn}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
            {!compact ? <Text style={styles.iconBtnText}>刷新</Text> : null}
          </Pressable>
          {onPromoteToForeground ? (
            <Pressable
              onPress={onPromoteToForeground}
              style={styles.iconBtn}
            >
              <Icon name="ArrowUpRight" size={13} color={palette.feishuBlue} />
              {!compact ? <Text style={styles.iconBtnText}>转前台</Text> : null}
            </Pressable>
          ) : null}
          {conversation.latestDraft.agentId && onOpenAgent ? (
            <Pressable
              onPress={() => onOpenAgent(conversation.latestDraft.agentId)}
              style={styles.iconBtn}
            >
              <Icon name="Bot" size={13} color={palette.feishuBlue} />
              {!compact ? <Text style={styles.iconBtnText}>打开助手</Text> : null}
            </Pressable>
          ) : null}
        </View>
      </View>

      {activeInquiries.length > 0 ? (
        <View style={styles.trackingBanner}>
          <View style={styles.trackingInfo}>
            <Text style={styles.trackingTitle} numberOfLines={1}>
              任务会话正在追踪此会话回复（{activeInquiries.length} 条活跃）
            </Text>
            <Text style={styles.trackingSub} numberOfLines={1}>
              {activeInquiries[0].topicText || activeInquiries[0].questionText}
            </Text>
          </View>
          <View style={styles.actionGroup}>
            {activeInquiries[0].originAgentId && onOpenAgent ? (
              <Pressable
                onPress={() => onOpenAgent(activeInquiries[0].originAgentId)}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>查看原会话</Text>
              </Pressable>
            ) : null}
            {onUntrackInquiries ? (
              <Pressable
                onPress={() => void onUntrackInquiries()}
                style={styles.dangerBtn}
              >
                <Text style={styles.dangerBtnText}>解除追踪</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <ScrollView
        ref={scrollRef as never}
        style={styles.messagesScroll}
        contentContainerStyle={styles.messagesContent}
      >
        {hasMore ? (
          <Pressable
            onPress={() => void loadOlderMessages()}
            disabled={loadingOlder}
            style={styles.loadMoreBtn}
          >
            <Text style={styles.loadMoreText}>
              {loadingOlder ? "加载更早消息..." : "加载更早的聊天记录"}
            </Text>
          </Pressable>
        ) : null}

        {loadingHistory && displayMessages.length === 0 ? (
          <Text style={[styles.subMeta, { textAlign: "center", paddingVertical: 24 }]}>
            正在加载聊天记录...
          </Text>
        ) : displayMessages.length === 0 ? (
          <Text style={[styles.subMeta, { textAlign: "center", paddingVertical: 24 }]}>
            本地暂无该会话历史消息
          </Text>
        ) : (
          displayMessages.map((msg, index) => {
            const prev = index > 0 ? displayMessages[index - 1] : null;
            const showDivider =
              !prev || Math.abs((msg.createTime || 0) - (prev.createTime || 0)) >= 300;
            const isOut = msg.direction === "out";
            const isTarget = Boolean(msg.msgId && targetMsgIds.has(msg.msgId));
            const senderTone = getAvatarTone(msg.senderId || msg.senderName || "u", palette.isDark);

            return (
              <View key={`${msg.id}-${msg.msgId}`} style={{ gap: 6 }}>
                {showDivider && msg.createTime ? (
                  <View style={styles.timeDivider}>
                    <Text style={styles.timeDividerText}>{formatFullTime(msg.createTime)}</Text>
                  </View>
                ) : null}

                {isOut ? (
                  <View style={styles.msgRowOut}>
                    <View style={styles.msgCol}>
                      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
                        {isTarget ? (
                          <View style={styles.targetBadge}>
                            <Text style={styles.targetBadgeText}>待回复目标</Text>
                          </View>
                        ) : null}
                        {msg.isAgentSent ? (
                          <View style={styles.aiTag}>
                            <Text style={styles.aiTagText}>AI 代发</Text>
                          </View>
                        ) : null}
                      </View>
                      <View style={isTarget ? styles.bubbleOutTarget : styles.bubbleOut}>
                        <MentionText
                          text={msg.content}
                          baseColor={palette.myBubbleText}
                          mentionColor={palette.feishuBlue}
                        />
                      </View>
                    </View>
                  </View>
                ) : (
                  <View style={styles.msgRowIn}>
                    <View style={[styles.msgMiniAvatar, { backgroundColor: senderTone.bg }]}>
                      <Text style={[styles.msgMiniAvatarText, { color: senderTone.text }]}>
                        {getAvatarInitial(msg.senderName || msg.senderId)}
                      </Text>
                    </View>
                    <View style={styles.msgCol}>
                      <View style={styles.msgSenderRow}>
                        <Text style={styles.msgSenderName}>
                          {msg.senderName || msg.senderId || "对方"}
                        </Text>
                        {msg.atMe ? (
                          <View style={styles.atMeBadge}>
                            <Text style={styles.atMeText}>@我</Text>
                          </View>
                        ) : null}
                        {isTarget ? (
                          <View style={styles.targetBadge}>
                            <Text style={styles.targetBadgeText}>待回复目标</Text>
                          </View>
                        ) : null}
                      </View>
                      <View style={isTarget ? styles.bubbleInTarget : styles.bubbleIn}>
                        <MentionText
                          text={msg.content}
                          baseColor={palette.inBubbleText}
                          mentionColor={palette.feishuBlue}
                        />
                      </View>
                    </View>
                  </View>
                )}
              </View>
            );
          })
        )}
      </ScrollView>

      {activeDraft ? (
        <View style={styles.dock}>
          <View style={styles.dockHeader}>
            <View style={styles.dockHeaderLeft}>
              <Icon name="Sparkles" size={14} color={palette.feishuBlue} />
              <Text style={styles.dockTitle}>
                AI 回复草稿（待确认{activeDraft.version > 1 ? ` · v${activeDraft.version}` : ""}）
              </Text>
              {(() => {
                const label = decisionLabel(activeDraft);
                if (!label) return null;
                return (
                  <View style={styles.warnPill}>
                    <Text style={styles.warnPillText}>{label}</Text>
                  </View>
                );
              })()}
            </View>
            <View style={styles.dockHeaderRight}>
              {pendingDrafts.length > 1 ? (
                <View style={styles.chipRow}>
                  {pendingDrafts.map((d, idx) => (
                    <Pressable
                      key={d.id}
                      onPress={() => setSelectedDraftId(d.id)}
                      style={d.id === activeDraft.id ? styles.chipActive : styles.chip}
                    >
                      <Text style={d.id === activeDraft.id ? styles.chipTextActive : styles.chipText}>
                        话题 {idx + 1}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
              <Pressable
                onPress={() => setDockCollapsed((v) => !v)}
                style={styles.dockToggleBtn}
              >
                <Icon
                  name={dockCollapsed ? "ChevronUp" : "ChevronDown"}
                  size={13}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={styles.dockToggleText}>{dockCollapsed ? "展开回复" : "收起"}</Text>
              </Pressable>
            </View>
          </View>

          {!dockCollapsed ? (
            <ScrollView
              style={styles.dockScroll}
              contentContainerStyle={styles.dockBody}
              keyboardShouldPersistTaps="handled"
            >
              {targetMessages.length > 0 ? (() => {
                const maxPreviewCount = compact ? 1 : 2;
                const visibleTargets = quoteExpanded
                  ? targetMessages
                  : targetMessages.slice(-maxPreviewCount);
                const hiddenCount = targetMessages.length - visibleTargets.length;
                const hasLongQuote =
                  hiddenCount > 0 ||
                  targetMessages.some((tm) => {
                    const cleaned = cleanMessageText(tm.content);
                    return cleaned.length > 60 || cleaned.includes("\n");
                  });
                return (
                  <View style={styles.quoteRefBox}>
                    <View style={styles.quoteRefHeaderRow}>
                      <Text style={styles.quoteRefHeader}>
                        正在回复{targetMessages.length > 1 ? `（合并 ${targetMessages.length} 条消息）` : ""}：
                      </Text>
                      {hasLongQuote ? (
                        <Pressable onPress={() => setQuoteExpanded((v) => !v)}>
                          <Text style={styles.quoteExpandLink}>
                            {quoteExpanded ? "收起原文" : "展开原文"}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                    {hiddenCount > 0 ? (
                      <Text style={styles.subMeta}>… 前面还有 {hiddenCount} 条合并消息</Text>
                    ) : null}
                    {visibleTargets.map((tm) => {
                      const previewText = quoteExpanded
                        ? tm.content
                        : cleanMessageText(tm.content).replace(/\s*\n+\s*/g, " ");
                      return (
                        <View
                          key={tm.msgId || `${tm.timestamp}-${tm.senderId}`}
                          style={styles.quoteRefLine}
                        >
                          <Text style={styles.subMeta}>
                            {tm.senderName || tm.senderId || "对方"}
                            {tm.timestamp ? ` · ${formatFullTime(tm.timestamp)}` : ""}
                          </Text>
                          <MentionText
                            text={previewText}
                            baseColor={theme.colors.foreground}
                            mentionColor={palette.feishuBlue}
                            numberOfLines={quoteExpanded ? undefined : 2}
                            fontSize={12.5}
                            lineHeight={18}
                          />
                        </View>
                      );
                    })}
                  </View>
                );
              })() : null}

              {activeDraft.handoffSummary ? (
                <View style={styles.reasoningBox}>
                  <Text style={styles.reasoningText}>转达要点：{activeDraft.handoffSummary}</Text>
                </View>
              ) : null}

              {activeDraft.reasoning ? (
                <View style={styles.reasoningBox}>
                  <Text style={styles.reasoningText}>AI 摘要：{activeDraft.reasoning}</Text>
                </View>
              ) : null}

              <View style={styles.chipRow}>
                <Text style={styles.subMeta}>方式：</Text>
                {(["direct", "quote", ...(activeDraft.anchor ? ["thread"] : [])] as ReplyMode[]).map(
                  (mode) => (
                    <Pressable
                      key={mode}
                      onPress={() => setReplyMode(mode)}
                      style={replyMode === mode ? styles.chipActive : styles.chip}
                    >
                      <Text style={replyMode === mode ? styles.chipTextActive : styles.chipText}>
                        {replyModeLabel(mode)}
                      </Text>
                    </Pressable>
                  ),
                )}
                {conversation.chatType !== "p2p" && lastSenderName ? (
                  <Pressable
                    onPress={() => setMentionSender((v) => !v)}
                    style={mentionSender ? styles.chipActive : styles.chip}
                  >
                    <Text style={mentionSender ? styles.chipTextActive : styles.chipText}>
                      {mentionSender ? "✓ " : ""}同时 @{lastSenderName}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {activeHasAttachments ? (
                <View style={styles.reasoningBox}>
                  <Text style={styles.reasoningText}>
                    {[
                      activeDraft.images && activeDraft.images.length > 0
                        ? `附图(${activeDraft.images.length})：${activeDraft.images.map((p) => p.split("/").pop() || p).join("、")}`
                        : "",
                      activeDraft.files && activeDraft.files.length > 0
                        ? `文件(${activeDraft.files.length})：${activeDraft.files.map((p) => p.split("/").pop() || p).join("、")}`
                        : "",
                      activeDraft.forwardMsgIds && activeDraft.forwardMsgIds.length > 0
                        ? `${activeDraft.forwardMerge ? "合并转发" : "转发"}(${activeDraft.forwardMsgIds.length})：${activeDraft.forwardMsgIds.join(", ")}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>
              ) : null}

              <TextInput
                multiline
                value={draftText}
                onChangeText={setDraftText}
                placeholder={
                  activeDraft.suggestedAction === "ignore"
                    ? "AI 建议忽略；如需亲自回复，可直接在此输入内容..."
                    : activeHasAttachments
                      ? "可选：补充附言文字（留空则仅发送上方附件/转发）..."
                      : "编辑回复草稿..."
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                style={styles.draftInput}
                editable={!busy}
              />

              {activeDraft.sentResult ? (
                <Text style={styles.errorText}>{activeDraft.sentResult}</Text>
              ) : null}

              {onReact && (activeDraft.latestMsgId || activeDraft.messages.length > 0) ? (
                <View style={styles.actionGroup}>
                  <Text style={styles.subMeta}>快捷贴表情：</Text>
                  {QUICK_LARK_REACTIONS.slice(0, 4).map((item) => {
                    const recommended = activeDraft.reactionType === item.type;
                    return (
                      <Pressable
                        key={item.type}
                        onPress={() => void handleReact(item.type)}
                        disabled={busy}
                        style={[
                          styles.chip,
                          recommended && styles.chipActive,
                          busy && { opacity: 0.5 },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            recommended && styles.chipTextActive,
                          ]}
                        >
                          {item.emoji} {item.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              <View style={styles.actionBar}>
                <View style={styles.actionGroup}>
                  <Pressable
                    onPress={() => void handleSend()}
                    disabled={busy || (!draftText.trim() && !activeHasAttachments)}
                    style={[
                      styles.primaryBtn,
                      (busy || (!draftText.trim() && !activeHasAttachments)) && { opacity: 0.5 },
                    ]}
                  >
                    <Icon name="Send" size={14} color="#FFFFFF" />
                    <Text style={styles.primaryBtnText}>{busy ? "发送中..." : "确认发送"}</Text>
                  </Pressable>

                  <Pressable
                    onPress={() => setRevising((v) => !v)}
                    disabled={busy}
                    style={styles.secondaryBtn}
                  >
                    <Text style={styles.secondaryBtnText}>让 AI 重写</Text>
                  </Pressable>

                  <Pressable
                    onPress={() => void handleIgnore()}
                    disabled={busy}
                    style={styles.secondaryBtn}
                  >
                    <Text style={styles.secondaryBtnText}>忽略</Text>
                  </Pressable>
                </View>

                <Pressable
                  onPress={() => void handleBlock()}
                  disabled={busy}
                  style={styles.dangerBtn}
                >
                  <Text style={styles.dangerBtnText}>
                    {lastSenderName ? `屏蔽「${lastSenderName}」` : "拉黑此账号"}
                  </Text>
                </Pressable>
              </View>

              {revising ? (
                <View style={{ gap: 8 }}>
                  <TextInput
                    value={instruction}
                    onChangeText={setInstruction}
                    placeholder="告诉 AI 怎么改，例如：语气更委婉一点 / 告诉他明天下午给答复"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.reviseInput}
                    editable={!busy}
                  />
                  <View style={styles.actionGroup}>
                    <Pressable
                      onPress={() => void handleReviseSubmit()}
                      disabled={busy || !instruction.trim()}
                      style={[styles.primaryBtn, (busy || !instruction.trim()) && { opacity: 0.5 }]}
                    >
                      <Text style={styles.primaryBtnText}>发给 AI 重写</Text>
                    </Pressable>
                    <Pressable onPress={() => setRevising(false)} style={styles.secondaryBtn}>
                      <Text style={styles.secondaryBtnText}>取消</Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
            </ScrollView>
          ) : null}
        </View>
      ) : activeProcessingDraft ? (
        <View style={styles.resolvedDock}>
          <View style={styles.resolvedRow}>
            <View style={styles.actionGroup}>
              <View style={styles.chipActive}>
                <Text style={styles.chipTextActive}>
                  AI 正在排查起草中…（已耗时 {elapsedSec}s）
                </Text>
              </View>
            </View>
            <View style={styles.actionGroup}>
              {activeProcessingDraft.agentId && onOpenAgent ? (
                <Pressable
                  onPress={() => onOpenAgent(activeProcessingDraft.agentId)}
                  style={styles.secondaryBtn}
                >
                  <Text style={styles.secondaryBtnText}>打开助手看进展</Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => void onIgnore(activeProcessingDraft.id)}
                disabled={busy}
                style={styles.dangerBtn}
              >
                <Text style={styles.dangerBtnText}>取消本次起草</Text>
              </Pressable>
            </View>
          </View>
          {activeProcessingDraft.messages.length > 0 ? (
            <Text style={styles.subMeta} numberOfLines={2}>
              来信：{activeProcessingDraft.messages[activeProcessingDraft.messages.length - 1]?.senderName || "对方"}：
              {cleanMessageText(
                activeProcessingDraft.messages[activeProcessingDraft.messages.length - 1]?.content || "",
              )}
            </Text>
          ) : null}
          <Text style={styles.subMeta}>
            提示：如果你已在飞书手动回复该消息，AI 完成后会自动检测并取消本次草稿，不会重复发送。
          </Text>
        </View>
      ) : (
        <View style={styles.resolvedDock}>
          <View style={styles.resolvedRow}>
            <View style={styles.actionGroup}>
              {conversation.latestDraft.status === "sent" ? (
                <View
                  style={
                    conversation.latestDraft.decision === "handoff_ack"
                      ? styles.warnPill
                      : styles.statusPillSuccess
                  }
                >
                  <Text
                    style={
                      conversation.latestDraft.decision === "handoff_ack"
                        ? styles.warnPillText
                        : styles.statusPillSuccessText
                    }
                  >
                    {conversation.latestDraft.autoReplied
                      ? conversation.latestDraft.decision === "handoff_ack"
                        ? "AI 已先行转达真人 · 需你接管"
                        : conversation.latestDraft.decision === "react_only"
                          ? "✓ AI 已自动贴表情回应"
                          : conversation.latestDraft.decision === "collect_info"
                            ? "✓ AI 已前置追问收集信息"
                            : "✓ AI 已自动回复"
                      : "✓ 已确认发送"}
                  </Text>
                </View>
              ) : (
                <View style={styles.statusPillMuted}>
                  <Text style={styles.statusPillMutedText}>已忽略 · 暂无待确认草稿</Text>
                </View>
              )}
              {conversation.latestDraft.resolvedAt ? (
                <Text style={styles.subMeta}>
                  {formatFullTime(conversation.latestDraft.resolvedAt)}
                </Text>
              ) : null}
            </View>
            <View style={styles.actionGroup}>
              <Pressable
                onPress={() => void handleBlock()}
                disabled={busy}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>屏蔽此账号</Text>
              </Pressable>
              <Pressable
                onPress={() => void onDelete(conversation.latestDraft.id)}
                disabled={busy}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>删除此条记录</Text>
              </Pressable>
            </View>
          </View>
          {conversation.latestDraft.handoffSummary ? (
            <View style={styles.reasoningBox}>
              <Text style={styles.reasoningText}>
                转达要点：{conversation.latestDraft.handoffSummary}
              </Text>
            </View>
          ) : null}
          {conversation.latestDraft.sentResult ? (
            <Text style={styles.subMeta} numberOfLines={2}>
              记录：{conversation.latestDraft.sentResult}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}
