import {
  useRpc,
  useSettings,
  useSubscription,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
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
  approveDraftRpc,
  buildChannelModePatch,
  channelModeToAutoReplyPolicy,
  checkAuthRpc,
  controlListenerRpc,
  deleteDraftRpc,
  ensureAgentRpc,
  formatReactionLabel,
  getChannelAllowChatIds,
  getChannelExcludeChatIds,
  getSnapshotRpc,
  ignoreDraftRpc,
  inboxWatch,
  larkInboxSettings,
  mergeAutoAllowedGroupChatIds,
  promoteSessionRpc,
  pruneStaleBoundAgentsFromChatWorkspaces,
  reactDraftRpc,
  resolveChannelModes,
  reviseDraftRpc,
  stripStaleBoundAgent,
  untrackInquiryRpc,
  type BridgeStatus,
  type ChatWorkspaceBinding,
  type DraftItem,
  type InboxSnapshot,
  type LarkReactionType,
  type ReplyMode,
} from "../shared/contracts";
import { ChatPane, type ConversationGroup } from "./chat-pane";
import { PromoteSessionModal, type PromoteTargetDir } from "./promote-session-modal";
import { LarkSettingsScreen } from "./settings-screen";
import { TokenStatsPanel } from "./token-stats-panel";
import { WorkspaceBindingModal } from "./workspace-binding-picker";
import {
  buildFeishuPalette,
  cleanMessageText,
  formatListTime,
  getAvatarInitial,
  getAvatarTone,
} from "./feishu-theme";

type FilterKey = "all" | "pending" | "sent" | "ignored";

function listenerBadge(
  status: BridgeStatus,
  colors: PluginScreenProps["theme"]["colors"],
): { label: string; color: string } {
  switch (status.listenerState) {
    case "running":
      return { label: "监听运行中", color: colors.statusSuccess };
    case "external":
      return { label: "共享外部监听", color: colors.statusSuccess };
    case "unauthenticated":
      return { label: "待扫码登录", color: colors.statusWarning };
    case "missing_larkx":
      return { label: "未找到 LarkAgentX", color: colors.statusDanger };
    case "error":
      return { label: "监听异常", color: colors.statusDanger };
    default:
      return { label: "已停止", color: colors.foregroundMuted };
  }
}

export function LarkInboxScreen({ theme, host, layout, params, navigation }: PluginScreenProps) {
  const toast = useToast();
  const palette = useMemo(() => buildFeishuPalette(theme), [theme]);
  const settingsState = useSettings(larkInboxSettings);
  const fetchSnapshot = useRpc(getSnapshotRpc);
  const approveDraft = useRpc(approveDraftRpc);
  const reactDraft = useRpc(reactDraftRpc);
  const ignoreDraft = useRpc(ignoreDraftRpc);
  const reviseDraft = useRpc(reviseDraftRpc);
  const deleteDraft = useRpc(deleteDraftRpc);
  const controlBridge = useRpc(controlListenerRpc);
  const ensureAgent = useRpc(ensureAgentRpc);
  const checkAuth = useRpc(checkAuthRpc);
  const promoteSession = useRpc(promoteSessionRpc);
  const untrackInquiry = useRpc(untrackInquiryRpc);

  const [snapshot, setSnapshot] = useState<InboxSnapshot | null>(null);
  const [filter, setFilter] = useState<FilterKey>(
    params.tab === "sent" || params.tab === "ignored" || params.tab === "pending"
      ? params.tab
      : "all",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedChatId, setSelectedChatId] = useState<string>("");
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [showSettings, setShowSettings] = useState(params.tab === "settings");
  const [showTokenStats, setShowTokenStats] = useState(params.tab === "stats");
  const [actionBusy, setActionBusy] = useState(false);
  const [wsPickerChat, setWsPickerChat] = useState<ConversationGroup | null>(null);
  const [promoteChat, setPromoteChat] = useState<ConversationGroup | null>(null);
  const [promoting, setPromoting] = useState(false);

  useEffect(() => {
    if (params.tab === "settings") {
      setShowSettings(true);
      setShowTokenStats(false);
      return;
    }
    if (params.tab === "stats") {
      setShowTokenStats(true);
      setShowSettings(false);
      return;
    }
    if (params.tab === "pending" || params.tab === "sent" || params.tab === "ignored") {
      setShowSettings(false);
      setShowTokenStats(false);
      setFilter(params.tab);
    }
  }, [params.tab]);

  useEffect(() => {
    void fetchSnapshot({})
      .then((snap) => setSnapshot(snap))
      .catch(() => {});
  }, [fetchSnapshot]);

  useSubscription(inboxWatch, {}, (next) => {
    setSnapshot(next);
  });

  const status = snapshot?.status ?? null;
  const drafts = snapshot?.drafts ?? [];
  const activeInquiries = snapshot?.activeInquiries ?? [];
  const staleBoundAgentIds = snapshot?.staleBoundAgentIds ?? [];
  const autoAllowedGroupChatIds = snapshot?.autoAllowedGroupChatIds ?? [];
  const lastPrunedStaleKeyRef = useRef("");
  const lastAutoAllowKeyRef = useRef("");

  // Automatically persist cleanup of archived/deleted bound foreground agentIds
  useEffect(() => {
    if (settingsState.status !== "ready" || settingsState.saving) return;
    if (staleBoundAgentIds.length === 0) return;
    const pruned = pruneStaleBoundAgentsFromChatWorkspaces(
      settingsState.values.chatWorkspaces,
      staleBoundAgentIds,
    );
    if (!pruned.changed) return;
    const attemptKey = `${settingsState.revision}:${staleBoundAgentIds.join(",")}`;
    if (lastPrunedStaleKeyRef.current === attemptKey) return;
    lastPrunedStaleKeyRef.current = attemptKey;
    void settingsState.save(
      {
        ...settingsState.values,
        chatWorkspaces: pruned.nextMap,
      },
      settingsState.revision,
    );
  }, [settingsState, staleBoundAgentIds]);

  // Automatically persist groups whitelisted by owner /ai commands into groupAllowChatIds
  useEffect(() => {
    if (settingsState.status !== "ready" || settingsState.saving) return;
    if (autoAllowedGroupChatIds.length === 0) return;
    const merged = mergeAutoAllowedGroupChatIds(settingsState.values, autoAllowedGroupChatIds);
    if (!merged.changed) return;
    const attemptKey = `${settingsState.revision}:${autoAllowedGroupChatIds.join(",")}`;
    if (lastAutoAllowKeyRef.current === attemptKey) return;
    lastAutoAllowKeyRef.current = attemptKey;
    void settingsState.save(
      {
        ...settingsState.values,
        groupAllowChatIds: merged.nextCsv,
      },
      settingsState.revision,
    );
  }, [settingsState, autoAllowedGroupChatIds]);

  const getEffectiveChatBinding = useCallback(
    (chatId: string): ChatWorkspaceBinding | null => {
      if (settingsState.status !== "ready") return null;
      return stripStaleBoundAgent(
        settingsState.values.chatWorkspaces?.[chatId] ?? null,
        staleBoundAgentIds,
      );
    },
    [settingsState, staleBoundAgentIds],
  );

  // Group inbox drafts by chatId so each person/group appears once on the left
  const conversations: ConversationGroup[] = useMemo(() => {
    const map = new Map<string, DraftItem[]>();
    for (const d of drafts) {
      const list = map.get(d.chatId);
      if (list) list.push(d);
      else map.set(d.chatId, [d]);
    }

    const groups: ConversationGroup[] = [];
    for (const [chatId, list] of map.entries()) {
      const sorted = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
      const processingDrafts = sorted.filter((d) => d.status === "processing");
      const pendingDrafts = sorted.filter((d) => d.status === "pending");
      const latestDraft = processingDrafts[0] ?? pendingDrafts[0] ?? sorted[0];
      const lastMsg = latestDraft.messages[latestDraft.messages.length - 1];
      const attachmentFallback = [
        latestDraft.images && latestDraft.images.length > 0
          ? `[图片×${latestDraft.images.length}]`
          : "",
        latestDraft.files && latestDraft.files.length > 0
          ? `[文件×${latestDraft.files.length}]`
          : "",
        latestDraft.forwardMsgIds && latestDraft.forwardMsgIds.length > 0
          ? `[${latestDraft.forwardMerge ? "合并转发" : "转发"}×${latestDraft.forwardMsgIds.length}]`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
      const previewSource = lastMsg
        ? `${latestDraft.chatType !== "p2p" && lastMsg.senderName ? `${lastMsg.senderName}: ` : ""}${cleanMessageText(lastMsg.content)}`
        : latestDraft.draftText || attachmentFallback || latestDraft.reasoning || "查看详情";

      groups.push({
        chatId,
        chatName: latestDraft.chatName || chatId,
        chatType: latestDraft.chatType,
        drafts: sorted,
        processingDrafts,
        pendingDrafts,
        latestDraft,
        latestUpdatedAt: sorted[0].updatedAt,
        previewText: previewSource,
      });
    }

    groups.sort((a, b) => {
      const aActive = a.processingDrafts.length > 0 || a.pendingDrafts.length > 0;
      const bActive = b.processingDrafts.length > 0 || b.pendingDrafts.length > 0;
      if (aActive && !bActive) return -1;
      if (!aActive && bActive) return 1;
      return b.latestUpdatedAt - a.latestUpdatedAt;
    });
    return groups;
  }, [drafts]);

  const counts = useMemo(() => {
    let pending = 0;
    let sent = 0;
    let ignored = 0;
    for (const g of conversations) {
      if (g.pendingDrafts.length > 0 || g.processingDrafts.length > 0) pending += 1;
      if (g.drafts.some((d) => d.status === "sent")) sent += 1;
      if (g.drafts.some((d) => d.status === "ignored")) ignored += 1;
    }
    return { all: conversations.length, pending, sent, ignored };
  }, [conversations]);

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((g) => {
      if (filter === "pending" && g.pendingDrafts.length === 0 && g.processingDrafts.length === 0) {
        return false;
      }
      if (filter === "sent" && !g.drafts.some((d) => d.status === "sent")) return false;
      if (filter === "ignored" && !g.drafts.some((d) => d.status === "ignored")) return false;
      if (!q) return true;
      return (
        g.chatName.toLowerCase().includes(q) ||
        g.previewText.toLowerCase().includes(q) ||
        g.chatId.toLowerCase().includes(q)
      );
    });
  }, [conversations, filter, searchQuery]);

  // Select chat from notification params or auto-select first conversation on desktop
  useEffect(() => {
    if (params.draftId) {
      const target = drafts.find((d) => d.id === params.draftId);
      if (target) {
        setSelectedChatId(target.chatId);
        if (layout.compact) setMobileShowDetail(true);
        return;
      }
    }
    if (
      !layout.compact &&
      filteredConversations.length > 0 &&
      !filteredConversations.some((c) => c.chatId === selectedChatId)
    ) {
      setSelectedChatId(filteredConversations[0].chatId);
    }
  }, [params.draftId, drafts, filteredConversations, selectedChatId, layout.compact]);

  const selectedConversation = useMemo(
    () =>
      conversations.find((c) => c.chatId === selectedChatId) ??
      (!layout.compact ? filteredConversations[0] ?? null : null),
    [conversations, filteredConversations, selectedChatId, layout.compact],
  );

  const handleApprove = useCallback(
    async (id: string, draftText: string, replyMode: ReplyMode, mentionSender: boolean) => {
      const res = await approveDraft({ id, draftText, replyMode, mentionSender });
      if (res.ok) {
        toast.show("飞书回复已发送", { variant: "success" });
      } else {
        toast.error(res.error || "发送失败");
      }
    },
    [approveDraft, toast],
  );

  const handleReact = useCallback(
    async (id: string, reactionType: LarkReactionType, msgId?: string) => {
      const res = await reactDraft({ id, reactionType, msgId });
      if (res.ok) {
        toast.show(`已贴表情 ${formatReactionLabel(reactionType)}`, { variant: "success" });
      } else {
        toast.error(res.error || "贴表情失败");
      }
    },
    [reactDraft, toast],
  );

  const handleIgnore = useCallback(
    async (id: string) => {
      const res = await ignoreDraft({ id });
      if (res.ok) toast.show("已忽略该消息", { variant: "info" });
    },
    [ignoreDraft, toast],
  );

  const handleBlockSender = useCallback(
    async (draft: DraftItem) => {
      if (settingsState.status !== "ready") {
        toast.error("配置尚未就绪，请稍后再试");
        return;
      }
      const appendUnique = (csv: string, additions: string[]) => {
        const list = csv
          .split(/[\n,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const set = new Set(list);
        for (const item of additions) {
          const v = item.trim();
          if (v && !set.has(v)) {
            set.add(v);
            list.push(v);
          }
        }
        return list.join(", ");
      };

      const latestMsg = draft.messages[draft.messages.length - 1];
      const senderKeys: string[] = [];
      if (latestMsg?.senderId) senderKeys.push(latestMsg.senderId);
      if (latestMsg?.senderName) senderKeys.push(latestMsg.senderName);
      if (senderKeys.length === 0 && draft.chatType === "p2p" && draft.chatName) {
        senderKeys.push(draft.chatName);
      }

      const nextExcludeSenders = appendUnique(settingsState.values.excludeSenders, senderKeys);
      const nextExcludeChats =
        draft.chatType === "p2p" && draft.chatId
          ? appendUnique(settingsState.values.excludeChats, [draft.chatId])
          : settingsState.values.excludeChats;

      const saved = await settingsState.save(
        {
          ...settingsState.values,
          excludeSenders: nextExcludeSenders,
          excludeChats: nextExcludeChats,
        },
        settingsState.revision,
      );
      if (!saved) {
        toast.error(settingsState.saveError || "写入黑名单失败");
        return;
      }
      const displayName = latestMsg?.senderName || draft.chatName || draft.chatId;
      await ignoreDraft({ id: draft.id, reason: `已将「${displayName}」加入黑名单` });
      toast.show(`已将「${displayName}」加入黑名单，后续不再打扰`, { variant: "success" });
    },
    [ignoreDraft, settingsState, toast],
  );

  const handleRevise = useCallback(
    async (id: string, instruction: string) => {
      const res = await reviseDraft({ id, instruction });
      if (res.ok) {
        toast.show("已通知 AI 重写草稿，稍候自动刷新", { variant: "info" });
      } else {
        toast.error(res.error || "通知 AI 失败");
      }
    },
    [reviseDraft, toast],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      await deleteDraft({ id });
      toast.show("已删除该记录", { variant: "info" });
    },
    [deleteDraft, toast],
  );

  const isChatAutoReplyActive = useCallback(
    (conv: ConversationGroup): boolean => {
      if (settingsState.status !== "ready") {
        return false;
      }
      const channelKey = conv.chatType === "p2p" ? "dm" : "group";
      const excluded = getChannelExcludeChatIds(settingsState.values, channelKey);
      if (excluded.includes(conv.chatId)) return false;

      const modes = resolveChannelModes(settingsState.values);
      const channelPolicy = channelModeToAutoReplyPolicy(
        conv.chatType === "p2p" ? modes.dm : modes.group,
      );
      if (channelPolicy === "all") return true;
      if (channelPolicy === "allowlist") {
        return getChannelAllowChatIds(settingsState.values, channelKey).includes(conv.chatId);
      }
      return false;
    },
    [settingsState],
  );

  const handleToggleChatAutoReply = useCallback(
    async (conv: ConversationGroup) => {
      if (settingsState.status !== "ready") {
        toast.error("配置尚未就绪，请稍后再试");
        return;
      }
      const splitCsv = (raw: string) =>
        raw
          .split(/[\n,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);

      const vals = settingsState.values;
      const modes = resolveChannelModes(vals);
      const isDm = conv.chatType === "p2p";
      const channelKey = isDm ? "dm" : "group";
      const channelMode = isDm ? modes.dm : modes.group;
      const channelPolicy = channelModeToAutoReplyPolicy(channelMode);

      if (channelPolicy === "all") {
        const channelExcluded = splitCsv(isDm ? vals.dmExcludeChatIds : vals.groupExcludeChatIds);
        const legacyExcluded = splitCsv(vals.autoReplyExcludeChats);
        const isExcluded =
          channelExcluded.includes(conv.chatId) || legacyExcluded.includes(conv.chatId);
        const nextChannelExcluded = isExcluded
          ? channelExcluded.filter((id) => id !== conv.chatId)
          : [...channelExcluded, conv.chatId];
        const nextLegacyExcluded = isExcluded
          ? legacyExcluded.filter((id) => id !== conv.chatId)
          : legacyExcluded;
        const saved = await settingsState.save(
          {
            ...vals,
            ...buildChannelModePatch(modes.dm, modes.group),
            ...(isDm
              ? { dmExcludeChatIds: nextChannelExcluded.join(", ") }
              : { groupExcludeChatIds: nextChannelExcluded.join(", ") }),
            autoReplyExcludeChats: nextLegacyExcluded.join(", "),
          },
          settingsState.revision,
        );
        if (!saved) {
          toast.error(settingsState.saveError || "更新排除名单失败");
          return;
        }
        toast.show(
          isExcluded
            ? `已恢复「${conv.chatName}」免确认自动回复`
            : `已将「${conv.chatName}」设为需人工确认`,
          { variant: "success" },
        );
        return;
      }

      const channelAllowed = splitCsv(isDm ? vals.dmAllowChatIds : vals.groupAllowChatIds);
      const legacyAllowed = splitCsv(vals.autoReplyChatIds);
      const exists = channelAllowed.includes(conv.chatId) || legacyAllowed.includes(conv.chatId);
      const nextChannelAllowed = exists
        ? channelAllowed.filter((id) => id !== conv.chatId)
        : [...channelAllowed, conv.chatId];
      const nextLegacyAllowed = exists
        ? legacyAllowed.filter((id) => id !== conv.chatId)
        : legacyAllowed;
      const nextDmMode =
        isDm && !exists && channelModeToAutoReplyPolicy(modes.dm) === "off"
          ? modes.dm === "all_confirm"
            ? "all_allowlist_auto"
            : "allowlist_auto"
          : modes.dm;
      const nextGroupMode =
        !isDm && !exists && channelModeToAutoReplyPolicy(modes.group) === "off"
          ? modes.group === "all_confirm"
            ? "all_allowlist_auto"
            : "allowlist_auto"
          : modes.group;

      const saved = await settingsState.save(
        {
          ...vals,
          ...buildChannelModePatch(nextDmMode, nextGroupMode),
          ...(isDm
            ? { dmAllowChatIds: nextChannelAllowed.join(", ") }
            : { groupAllowChatIds: nextChannelAllowed.join(", ") }),
          autoReplyChatIds: nextLegacyAllowed.join(", "),
        },
        settingsState.revision,
      );
      if (!saved) {
        toast.error(settingsState.saveError || "更新自动回复配置失败");
        return;
      }
      toast.show(
        exists
          ? `已将「${conv.chatName}」移出${channelKey === "dm" ? "私聊" : "群聊"}白名单`
          : `已将「${conv.chatName}」加入${channelKey === "dm" ? "私聊" : "群聊"}白名单`,
        { variant: "success" },
      );
    },
    [settingsState, toast],
  );

  const handleOpenWorkspacePicker = useCallback((conv: ConversationGroup) => {
    setWsPickerChat(conv);
  }, []);

  const handleOpenPromoteModal = useCallback((conv: ConversationGroup) => {
    setPromoteChat(conv);
  }, []);

  const handleUntrackInquiries = useCallback(
    async (conv: ConversationGroup) => {
      try {
        const res = await untrackInquiry({ chatId: conv.chatId });
        if (res.ok) {
          toast.show(
            res.removedCount > 0
              ? `已解除「${conv.chatName}」的回复追踪（${res.removedCount} 条）`
              : `「${conv.chatName}」当前无活跃追踪`,
            { variant: "success" },
          );
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [toast, untrackInquiry],
  );

  const handleConfirmPromote = useCallback(
    async (
      conv: ConversationGroup,
      options: {
        title: string;
        bindChat: boolean;
        targetOverridden: boolean;
        target: PromoteTargetDir | null;
      },
    ) => {
      if (promoting) return;
      setPromoting(true);
      try {
        const defaultCwd =
          settingsState.status === "ready"
            ? settingsState.values.defaultWorkspaceCwd.trim() || "~"
            : "~";
        const res = await promoteSession({
          chatId: conv.chatId,
          chatName: conv.chatName,
          sourceAgentId: conv.latestDraft.agentId || undefined,
          title: options.title || undefined,
          bindChat: options.bindChat,
          ...(options.targetOverridden
            ? {
                cwd: options.target?.cwd || defaultCwd,
                workspaceId: options.target?.workspaceId || "",
              }
            : {}),
        });
        if (!res.ok || !res.agentId) {
          toast.error(res.error || "转前台会话失败");
          return;
        }

        if (options.bindChat && settingsState.status === "ready") {
          const prevBinding = getEffectiveChatBinding(conv.chatId);
          const nextMap = { ...(settingsState.values.chatWorkspaces ?? {}) };
          if (options.targetOverridden) {
            nextMap[conv.chatId] = {
              projectId: options.target?.projectId ?? "",
              workspaceId: res.workspaceId ?? options.target?.workspaceId ?? "",
              agentId: res.agentId,
              cwd: res.cwd ?? options.target?.cwd ?? "",
              label: res.title || options.target?.label || conv.chatName,
            };
          } else {
            nextMap[conv.chatId] = {
              projectId: prevBinding?.projectId ?? "",
              workspaceId: res.workspaceId ?? prevBinding?.workspaceId ?? "",
              agentId: res.agentId,
              cwd: res.cwd ?? prevBinding?.cwd ?? "",
              label: res.title || prevBinding?.label || conv.chatName,
            };
          }
          const saved = await settingsState.save(
            {
              ...settingsState.values,
              chatWorkspaces: nextMap,
            },
            settingsState.revision,
          );
          if (!saved) {
            toast.error(settingsState.saveError || "前台会话已创建，但绑定飞书会话失败");
          }
        }

        setPromoteChat(null);
        toast.show(
          options.bindChat
            ? `已转前台并绑定「${conv.chatName}」`
            : `已创建前台跟进任务「${res.title || conv.chatName}」`,
          { variant: "success" },
        );
        navigation?.openAgent({ agentId: res.agentId, focusHost: true });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setPromoting(false);
      }
    },
    [getEffectiveChatBinding, navigation, promoteSession, promoting, settingsState, toast],
  );

  const handleSaveWorkspaceBinding = useCallback(
    async (conv: ConversationGroup, binding: ChatWorkspaceBinding | null) => {
      if (settingsState.status !== "ready") {
        toast.error("配置尚未就绪，请稍后再试");
        return;
      }
      const nextMap = { ...(settingsState.values.chatWorkspaces ?? {}) };
      if (!binding || (!binding.workspaceId && !binding.agentId && !binding.cwd)) {
        delete nextMap[conv.chatId];
      } else {
        nextMap[conv.chatId] = binding;
      }
      const saved = await settingsState.save(
        {
          ...settingsState.values,
          chatWorkspaces: nextMap,
        },
        settingsState.revision,
      );
      if (!saved) {
        toast.error(settingsState.saveError || "保存工作区绑定失败");
        return;
      }
      setWsPickerChat(null);
      toast.show(
        binding
          ? `已将「${conv.chatName}」绑定到「${binding.label || binding.cwd}」，下条消息自动生效`
          : `已将「${conv.chatName}」恢复为全局默认工作目录`,
        { variant: "success" },
      );
    },
    [settingsState, toast],
  );

  const handleEnsureAgent = useCallback(async () => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await ensureAgent({});
      if (!res.ok || !res.agentId) {
        toast.error(res.error || "创建飞书助手失败");
        return;
      }
      if (settingsState.status === "ready") {
        await settingsState.save(
          {
            ...settingsState.values,
            targetAgentId: res.agentId,
            defaultProvider: res.provider ?? settingsState.values.defaultProvider,
          },
          settingsState.revision,
        );
      }
      toast.show(`已创建并绑定飞书助手 (${res.provider ?? "就绪"})`, { variant: "success" });
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, ensureAgent, settingsState, toast]);

  const handlePollNow = useCallback(async () => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await controlBridge({ action: "poll_now" });
      toast.show(res.message, { variant: "info" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, controlBridge, toast]);

  const handleCheckAuth = useCallback(async () => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await checkAuth({});
      if (res.authenticated) {
        toast.show("飞书登录凭证有效，监听已就绪", { variant: "success" });
      } else {
        toast.error(`飞书凭证未就绪: ${res.output}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, checkAuth, toast]);

  const loginCommand = status
    ? `${status.larkxDir}/.venv/bin/lark auth qr${status.region === "lark" ? " --region lark" : ""}`
    : "~/.local/share/larkagentx/.venv/bin/lark auth qr";

  const badge = status ? listenerBadge(status, theme.colors) : null;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        topBar: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: layout.compact ? 12 : 16,
          paddingVertical: 8,
          backgroundColor: theme.colors.surface0,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          flexWrap: "wrap",
        },
        topLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexShrink: 1,
          flexWrap: "wrap",
        },
        statusDot: {
          width: 8,
          height: 8,
          borderRadius: 4,
        },
        topStatusText: {
          fontSize: 12.5,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        topMetaText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
        },
        topActions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        topBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        topBtnActive: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: palette.feishuBlueBorder,
          backgroundColor: palette.feishuBlueSoft,
        },
        topBtnText: {
          fontSize: 12,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        topBtnTextActive: {
          fontSize: 12,
          fontWeight: "600",
          color: palette.feishuBlue,
        },
        settingsScroll: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        settingsContent: {
          width: "100%",
          maxWidth: 840,
          alignSelf: "center",
          padding: layout.compact ? 12 : 20,
          paddingBottom: 40,
        },
        alertBanner: {
          paddingHorizontal: 16,
          paddingVertical: 10,
          backgroundColor: palette.warnBg,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 6,
        },
        alertTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: palette.warnText,
        },
        alertCode: {
          fontSize: 12,
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface0,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderRadius: 6,
        },
        alertBtnRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        },
        primaryMiniBtn: {
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 7,
          backgroundColor: palette.feishuBlue,
        },
        primaryMiniBtnText: {
          fontSize: 12,
          fontWeight: "600",
          color: "#FFFFFF",
        },
        body: {
          flex: 1,
          flexDirection: "row",
          minHeight: 0,
        },
        sidebar: {
          width: layout.compact ? "100%" : 296,
          borderRightWidth: layout.compact ? 0 : 1,
          borderRightColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        sidebarControls: {
          padding: 12,
          gap: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        },
        searchBox: {
          height: 34,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          fontSize: 12.5,
        },
        filterRow: {
          flexDirection: "row",
          gap: 5,
          flexWrap: "wrap",
        },
        filterChip: {
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 999,
          backgroundColor: theme.colors.surface1,
        },
        filterChipActive: {
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 999,
          backgroundColor: palette.feishuBlueSoft,
        },
        filterText: {
          fontSize: 11.5,
          fontWeight: "500",
          color: theme.colors.foregroundMuted,
        },
        filterTextActive: {
          fontSize: 11.5,
          fontWeight: "700",
          color: palette.feishuBlue,
        },
        listScroll: {
          flex: 1,
        },
        listContent: {
          padding: 8,
          gap: 4,
        },
        convRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 10,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: "transparent",
        },
        convRowActive: {
          backgroundColor: palette.selectedRowBg,
          borderColor: palette.selectedRowBorder,
        },
        convAvatar: {
          width: 38,
          height: 38,
          borderRadius: 19,
          alignItems: "center",
          justifyContent: "center",
        },
        convAvatarText: {
          fontSize: 15,
          fontWeight: "700",
        },
        convMain: {
          flex: 1,
          minWidth: 0,
          gap: 3,
        },
        convTopLine: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        },
        convName: {
          fontSize: 13.5,
          fontWeight: "600",
          color: theme.colors.foreground,
          flex: 1,
        },
        convTime: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        convBottomLine: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        },
        convPreview: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          flex: 1,
        },
        pendingBadge: {
          minWidth: 18,
          height: 18,
          borderRadius: 9,
          paddingHorizontal: 5,
          backgroundColor: palette.feishuBlue,
          alignItems: "center",
          justifyContent: "center",
        },
        pendingBadgeText: {
          color: "#FFFFFF",
          fontSize: 10.5,
          fontWeight: "700",
        },
        processingBadge: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: palette.feishuBlueSoft,
          borderWidth: 1,
          borderColor: palette.feishuBlueBorder,
        },
        processingBadgeText: {
          color: palette.feishuBlue,
          fontSize: 10.5,
          fontWeight: "600",
        },
        wsItem: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        wsItemActive: {
          borderColor: palette.feishuBlueBorder,
          backgroundColor: palette.feishuBlueSoft,
        },
        wsTitle: {
          fontSize: 13.5,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        wsSub: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
        },
        miniStatusTag: {
          fontSize: 10.5,
          color: theme.colors.foregroundMuted,
        },
        emptyPane: {
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 32,
          gap: 8,
          backgroundColor: palette.chatCanvasBg,
        },
        emptyTitle: {
          fontSize: 14,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        emptyHint: {
          fontSize: 12.5,
          color: theme.colors.foregroundMuted,
          textAlign: "center",
        },
      }),
    [theme, palette, layout.compact],
  );

  const showListPane = !layout.compact || !mobileShowDetail;
  const showDetailPane = !layout.compact || mobileShowDetail;
  const isPerChatMode = (status?.sessionMode ?? "per_chat_background") !== "shared";
  const needsSharedAgent = Boolean(status && !isPerChatMode && !status.targetAgentId);

  if (showTokenStats) {
    return (
      <View style={styles.root}>
        <View style={styles.topBar}>
          <View style={styles.topLeft}>
            <Pressable onPress={() => setShowTokenStats(false)} style={styles.topBtn}>
              <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
              <Text style={styles.topBtnText}>返回收件箱</Text>
            </Pressable>
            <Text style={styles.topStatusText}>飞书回复 Token 消耗统计</Text>
          </View>
          <View style={styles.topActions}>
            <View style={[styles.statusDot, { backgroundColor: badge?.color ?? theme.colors.foregroundMuted }]} />
            <Text style={styles.topMetaText}>{badge?.label ?? "连接中..."}</Text>
          </View>
        </View>
        <TokenStatsPanel theme={theme} compact={layout.compact} />
      </View>
    );
  }

  if (showSettings) {
    return (
      <View style={styles.root}>
        <View style={styles.topBar}>
          <View style={styles.topLeft}>
            <Pressable onPress={() => setShowSettings(false)} style={styles.topBtn}>
              <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
              <Text style={styles.topBtnText}>返回收件箱</Text>
            </Pressable>
            <Text style={styles.topStatusText}>飞书收件箱配置</Text>
          </View>
          <View style={styles.topActions}>
            <View style={[styles.statusDot, { backgroundColor: badge?.color ?? theme.colors.foregroundMuted }]} />
            <Text style={styles.topMetaText}>{badge?.label ?? "连接中..."}</Text>
          </View>
        </View>
        <ScrollView style={styles.settingsScroll} contentContainerStyle={styles.settingsContent}>
          <LarkSettingsScreen
            theme={theme}
            host={host}
            layout={layout}
            navigation={navigation}
          />
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {/* Compact 1-line status bar (hidden on mobile when viewing a chat detail for more room) */}
      {!(layout.compact && mobileShowDetail) ? (
        <View style={styles.topBar}>
          <View style={styles.topLeft}>
            <View style={[styles.statusDot, { backgroundColor: badge?.color ?? theme.colors.foregroundMuted }]} />
            <Text style={styles.topStatusText}>{badge?.label ?? "连接中..."}</Text>
            {status ? (
              <Text style={styles.topMetaText}>
                {status.accountName || (status.authenticated ? status.userId : "未登录")} · 游标 #
                {status.lastCursorId}
                {isPerChatMode ? ` · 独立会话 ${status.activeChatSessions} 个` : ""}
                {status.bufferedGroups > 0 ? ` · 防抖中 ${status.bufferedGroups}` : ""}
              </Text>
            ) : null}
          </View>
          <View style={styles.topActions}>
            {!isPerChatMode && status?.targetAgentId && navigation ? (
              <Pressable
                onPress={() =>
                  navigation.openAgent({ agentId: status.targetAgentId, focusHost: true })
                }
                style={styles.topBtn}
              >
                <Text style={styles.topBtnText}>打开飞书助手</Text>
              </Pressable>
            ) : null}
            <Pressable onPress={() => void handlePollNow()} disabled={actionBusy} style={styles.topBtn}>
              <Text style={styles.topBtnText}>立即轮询</Text>
            </Pressable>
            {!layout.compact ? (
              <Pressable
                onPress={() => void handleCheckAuth()}
                disabled={actionBusy}
                style={styles.topBtn}
              >
                <Text style={styles.topBtnText}>校验凭证</Text>
              </Pressable>
            ) : null}
            <Pressable onPress={() => setShowTokenStats(true)} style={styles.topBtn}>
              <Text style={styles.topBtnText}>Token 统计</Text>
            </Pressable>
            <Pressable onPress={() => setShowSettings(true)} style={styles.topBtnActive}>
              <Icon name="Settings" size={13} color={palette.feishuBlue} />
              <Text style={styles.topBtnTextActive}>配置</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Only expand alert banner when auth, shared agent, or error needs action */}
      {status && (!status.authenticated || needsSharedAgent || status.lastError) ? (
        <View style={styles.alertBanner}>
          {!status.authenticated ? (
            <>
              <Text style={styles.alertTitle}>请先在远程开发机完成一次飞书扫码登录</Text>
              <Text style={styles.alertCode}>{loginCommand}</Text>
              <View style={styles.alertBtnRow}>
                <Pressable
                  onPress={() => {
                    void copyText(loginCommand).then(() =>
                      toast.show("已复制扫码登录命令", { variant: "success" }),
                    );
                  }}
                  style={styles.primaryMiniBtn}
                >
                  <Text style={styles.primaryMiniBtnText}>复制登录命令</Text>
                </Pressable>
                <Pressable onPress={() => void handleCheckAuth()} style={styles.topBtn}>
                  <Text style={styles.topBtnText}>我已扫码，刷新状态</Text>
                </Pressable>
              </View>
            </>
          ) : null}

          {status.authenticated && needsSharedAgent ? (
            <View style={styles.alertBtnRow}>
              <Text style={styles.alertTitle}>尚未创建飞书消息助手</Text>
              <Pressable
                onPress={() => void handleEnsureAgent()}
                disabled={actionBusy}
                style={styles.primaryMiniBtn}
              >
                <Text style={styles.primaryMiniBtnText}>
                  {actionBusy ? "创建中..." : "一键创建飞书助手"}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {status.lastError ? (
            <Text style={{ fontSize: 12, color: palette.dangerText }}>
              最近异常：{status.lastError}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Split-pane Feishu-style Inbox */}
      <View style={styles.body}>
        {showListPane ? (
          <View style={styles.sidebar}>
            <View style={styles.sidebarControls}>
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="搜索联系人或群..."
                placeholderTextColor={theme.colors.foregroundMuted}
                style={styles.searchBox}
              />
              <View style={styles.filterRow}>
                {(
                  [
                    { key: "all", label: `全部 ${counts.all}` },
                    { key: "pending", label: `待确认 ${counts.pending}` },
                    { key: "sent", label: `已发 ${counts.sent}` },
                    { key: "ignored", label: `忽略 ${counts.ignored}` },
                  ] as const
                ).map((item) => (
                  <Pressable
                    key={item.key}
                    onPress={() => setFilter(item.key)}
                    style={filter === item.key ? styles.filterChipActive : styles.filterChip}
                  >
                    <Text style={filter === item.key ? styles.filterTextActive : styles.filterText}>
                      {item.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>

            <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent}>
              {filteredConversations.length === 0 ? (
                <View style={{ paddingVertical: 40, alignItems: "center", gap: 6 }}>
                  <Icon name="Inbox" size={24} color={theme.colors.foregroundMuted} />
                  <Text style={styles.emptyHint}>
                    {conversations.length === 0 ? "暂无进过收件箱的飞书会话" : "没有匹配的会话"}
                  </Text>
                </View>
              ) : (
                filteredConversations.map((conv) => {
                  const isSelected = selectedConversation?.chatId === conv.chatId;
                  const tone = getAvatarTone(conv.chatId || conv.chatName, palette.isDark);
                  const pendingCount = conv.pendingDrafts.length;
                  return (
                    <Pressable
                      key={conv.chatId}
                      onPress={() => {
                        setSelectedChatId(conv.chatId);
                        if (layout.compact) setMobileShowDetail(true);
                      }}
                      style={[styles.convRow, isSelected && styles.convRowActive]}
                    >
                      <View style={[styles.convAvatar, { backgroundColor: tone.bg }]}>
                        <Text style={[styles.convAvatarText, { color: tone.text }]}>
                          {getAvatarInitial(conv.chatName)}
                        </Text>
                      </View>
                      <View style={styles.convMain}>
                        <View style={styles.convTopLine}>
                          <Text style={styles.convName} numberOfLines={1}>
                            {conv.chatName}
                          </Text>
                          <Text style={styles.convTime}>
                            {formatListTime(conv.latestUpdatedAt)}
                          </Text>
                        </View>
                        <View style={styles.convBottomLine}>
                          <Text style={styles.convPreview} numberOfLines={1}>
                            {conv.previewText}
                          </Text>
                          {conv.processingDrafts.length > 0 ? (
                            <View style={styles.processingBadge}>
                              <Text style={styles.processingBadgeText}>排查中</Text>
                            </View>
                          ) : pendingCount > 0 ? (
                            <View style={styles.pendingBadge}>
                              <Text style={styles.pendingBadgeText}>{pendingCount}</Text>
                            </View>
                          ) : (
                            <Text style={styles.miniStatusTag}>
                              {conv.latestDraft.status === "sent" ? "已发" : "忽略"}
                            </Text>
                          )}
                        </View>
                      </View>
                    </Pressable>
                  );
                })
              )}
            </ScrollView>
          </View>
        ) : null}

        {showDetailPane ? (
          selectedConversation ? (
            <ChatPane
              conversation={selectedConversation}
              theme={theme}
              palette={palette}
              compact={layout.compact}
              defaultMentionSender={
                settingsState.status === "ready" ? settingsState.values.mentionSenderInGroup : true
              }
              autoReplyActive={isChatAutoReplyActive(selectedConversation)}
              workspaceBinding={getEffectiveChatBinding(selectedConversation.chatId)}
              activeInquiries={activeInquiries.filter(
                (inq) => inq.chatId === selectedConversation.chatId,
              )}
              initialDraftId={params.draftId}
              onBack={() => setMobileShowDetail(false)}
              onApprove={handleApprove}
              onReact={handleReact}
              onIgnore={handleIgnore}
              onBlockSender={handleBlockSender}
              onRevise={handleRevise}
              onDelete={handleDelete}
              onToggleAutoReply={() => handleToggleChatAutoReply(selectedConversation)}
              onOpenWorkspacePicker={() => handleOpenWorkspacePicker(selectedConversation)}
              onPromoteToForeground={() => handleOpenPromoteModal(selectedConversation)}
              onUntrackInquiries={() => handleUntrackInquiries(selectedConversation)}
              onOpenAgent={
                navigation
                  ? (agentId) => navigation.openAgent({ agentId, focusHost: true })
                  : undefined
              }
            />
          ) : (
            <View style={styles.emptyPane}>
              <Icon name="MessageSquare" size={32} color={palette.feishuBlue} />
              <Text style={styles.emptyTitle}>飞书收件箱</Text>
              <Text style={styles.emptyHint}>
                当有新的私聊或群聊 @你 的消息到达时，AI 会在此整理上下文并生成回复草稿等待确认。
              </Text>
            </View>
          )
        ) : null}
      </View>

      <WorkspaceBindingModal
        theme={theme}
        open={Boolean(wsPickerChat)}
        chatName={wsPickerChat?.chatName ?? ""}
        defaultWorkspaceCwd={
          settingsState.status === "ready" ? settingsState.values.defaultWorkspaceCwd : ""
        }
        binding={wsPickerChat ? getEffectiveChatBinding(wsPickerChat.chatId) : null}
        saving={settingsState.status === "ready" ? settingsState.saving : false}
        onClose={() => setWsPickerChat(null)}
        onSelect={(binding) => {
          if (!wsPickerChat) return;
          return handleSaveWorkspaceBinding(wsPickerChat, binding);
        }}
      />

      <PromoteSessionModal
        theme={theme}
        open={Boolean(promoteChat)}
        chatName={promoteChat?.chatName ?? ""}
        defaultWorkspaceCwd={
          settingsState.status === "ready" ? settingsState.values.defaultWorkspaceCwd : ""
        }
        currentBinding={promoteChat ? getEffectiveChatBinding(promoteChat.chatId) : null}
        submitting={promoting}
        onClose={() => setPromoteChat(null)}
        onConfirm={(opts) => {
          if (!promoteChat) return;
          return handleConfirmPromote(promoteChat, opts);
        }}
      />
    </View>
  );
}
