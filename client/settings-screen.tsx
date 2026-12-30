import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  buildChannelModePatch,
  channelModeToAutoReplyPolicy,
  checkAuthRpc,
  controlListenerRpc,
  ensureAgentRpc,
  getSnapshotRpc,
  larkInboxSettings,
  listProviderModelsRpc,
  resolveChannelModes,
  type BridgeStatus,
  type ChannelHandlingMode,
  type ChatWorkspaceBinding,
  type LarkInboxSettings,
} from "../shared/contracts";
import { EntityMultiPickerRow } from "./entity-picker";
import { ModelPickerRow, type ProviderCatalogItem } from "./model-picker";
import { ChatWorkspaceBindingsList } from "./workspace-binding-picker";

type ReadySettings = Extract<SettingsState<typeof larkInboxSettings.schema>, { status: "ready" }>;

const REGION_OPTIONS = [
  { label: "国内飞书 (feishu.cn)", value: "feishu" },
  { label: "国际版 Lark (larksuite.com)", value: "lark" },
] as const;

const REPLY_MODE_OPTIONS = [
  { label: "直接回复到主会话", value: "direct" },
  { label: "引用原消息回复", value: "quote" },
  { label: "按话题线程回复", value: "thread" },
] as const;

const SESSION_MODE_OPTIONS = [
  { label: "按人/群独立 · 后台静默（推荐）", value: "per_chat_background" },
  { label: "按人/群独立 · 显示在侧边栏", value: "per_chat_visible" },
  { label: "共用单个飞书助手", value: "shared" },
] as const;

const THINKING_OPTIONS = [
  { label: "High（高推理，推荐）", value: "high" },
  { label: "Extra High (xhigh)", value: "xhigh" },
  { label: "Medium（中）", value: "medium" },
  { label: "Low（低）", value: "low" },
  { label: "跟随模型默认", value: "" },
] as const;

const PERMISSION_MODE_OPTIONS = [
  { label: "Full Access（推荐）", value: "full-access" },
  { label: "Auto-review", value: "auto" },
  { label: "跟随 Provider 默认", value: "default" },
] as const;

const DM_MODE_OPTIONS: ReadonlyArray<{ label: string; value: ChannelHandlingMode }> = [
  { label: "不监听（仅 /ai 召唤）", value: "off" },
  { label: "仅白名单 · 自动回复（其余忽略）", value: "allowlist_auto" },
  { label: "仅白名单 · 人工确认（其余忽略）", value: "allowlist_confirm" },
  { label: "全部私聊 · 人工确认", value: "all_confirm" },
  { label: "全部私聊 · 白名单自动，其余确认", value: "all_allowlist_auto" },
  { label: "全部私聊 · 自动回复", value: "all_auto" },
];

const GROUP_MODE_OPTIONS: ReadonlyArray<{ label: string; value: ChannelHandlingMode }> = [
  { label: "不监听（仅 /ai 召唤）", value: "off" },
  { label: "仅白名单 · 自动回复（其余忽略）", value: "allowlist_auto" },
  { label: "仅白名单 · 人工确认（其余忽略）", value: "allowlist_confirm" },
  { label: "全部群（@我时）· 人工确认", value: "all_confirm" },
  { label: "全部群（@我时）· 白名单自动，其余确认", value: "all_allowlist_auto" },
  { label: "全部群（@我时）· 自动回复（谨慎）", value: "all_auto" },
];

const AUTO_REPLY_MODE_OPTIONS = [
  { label: "AI 智能判断（推荐）", value: "smart" },
  { label: "仅按范围规则直接发送", value: "rule_only" },
] as const;

const AUTO_REPLY_CONFIDENCE_OPTIONS = [
  { label: "仅高置信（推荐）", value: "high" },
  { label: "中高置信", value: "medium" },
] as const;

const MAX_FOLLOW_UP_OPTIONS = [
  { label: "1 轮", value: "1" },
  { label: "2 轮（推荐）", value: "2" },
  { label: "3 轮", value: "3" },
  { label: "5 轮", value: "5" },
] as const;

const REPLY_TONE_OPTIONS = [
  { label: "轻松口语（推荐）", value: "casual" },
  { label: "极简干练", value: "concise" },
  { label: "礼貌专业", value: "polite" },
] as const;

const PRE_ROUTER_MODE_OPTIONS = [
  { label: "生效模式（拦截无效触发 + 自动路由）", value: "active" },
  { label: "影子模式（仅记录决策与费用，不拦截）", value: "shadow" },
] as const;

const PRE_ROUTER_MODEL_OPTIONS = [
  { label: "DeepSeek Chat（推荐 · 低成本）", value: "deepseek-chat" },
  { label: "GPT-4o Mini", value: "gpt-4o-mini" },
  { label: "Gemini 2.5 Flash", value: "gemini-2.5-flash" },
  { label: "Claude Haiku 4.5", value: "claude-haiku-4-5" },
] as const;

const DEBOUNCE_PRESETS = [0, 3, 5, 8, 12, 15] as const;
const MAX_WAIT_PRESETS = [10, 20, 30, 60] as const;
const IDLE_RESET_PRESETS = [0, 15, 25, 45, 60, 120] as const;
const PENDING_AUTO_IGNORE_PRESETS = [0, 30, 60, 120, 240, 480, 1440] as const;

function buildNumberSelectOptions(
  presets: readonly number[],
  current: number,
  format: (n: number) => string,
): Array<{ label: string; value: string }> {
  const nums = new Set<number>(presets);
  nums.add(current);
  return [...nums]
    .sort((a, b) => a - b)
    .map((n) => ({ label: format(n), value: String(n) }));
}

function SettingsEditor({
  settings,
  theme,
}: {
  settings: ReadySettings;
  theme: PluginSurfaceProps["theme"];
}) {
  const toast = useToast();
  const fetchSnapshot = useRpc(getSnapshotRpc);
  const controlBridge = useRpc(controlListenerRpc);
  const ensureAgent = useRpc(ensureAgentRpc);
  const listProviderModels = useRpc(listProviderModelsRpc);
  const checkAuth = useRpc(checkAuthRpc);

  const [status, setStatus] = useState<BridgeStatus | null>(null);
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogItem[]>([]);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [textDraft, setTextDraft] = useState(() => ({
    defaultWorkspaceCwd: settings.values.defaultWorkspaceCwd,
    larkxDir: settings.values.larkxDir,
    larkxHome: settings.values.larkxHome,
    triggerKeywords: settings.values.triggerKeywords,
    myDisplayNames: settings.values.myDisplayNames,
    selfCommandPrefixes: settings.values.selfCommandPrefixes,
    reactionTriggerEmojis: settings.values.reactionTriggerEmojis,
    reactionTriggerDoneEmoji: settings.values.reactionTriggerDoneEmoji,
    botAllowSenders: settings.values.botAllowSenders,
    peerAiSignatureKeywords: settings.values.peerAiSignatureKeywords,
    autoReplyKeywords: settings.values.autoReplyKeywords,
    autoReplySignature: settings.values.autoReplySignature,
    outboundSendSignature: settings.values.outboundSendSignature,
    replyStylePrompt: settings.values.replyStylePrompt,
    customSystemPrompt: settings.values.customSystemPrompt,
  }));

  const refreshMeta = useCallback(async () => {
    try {
      const [snap, catalogRes] = await Promise.all([
        fetchSnapshot({}),
        listProviderModels({}),
      ]);
      setStatus(snap.status);
      setProviderCatalog(catalogRes.providers);
    } catch {
      // ignore
    }
  }, [fetchSnapshot, listProviderModels]);

  useEffect(() => {
    void refreshMeta();
  }, [refreshMeta]);

  const buildTextPatch = useCallback((): Partial<LarkInboxSettings> => {
    return {
      defaultWorkspaceCwd: textDraft.defaultWorkspaceCwd.trim(),
      larkxDir: textDraft.larkxDir.trim(),
      larkxHome: textDraft.larkxHome.trim(),
      triggerKeywords: textDraft.triggerKeywords,
      myDisplayNames: textDraft.myDisplayNames,
      selfCommandPrefixes: textDraft.selfCommandPrefixes,
      reactionTriggerEmojis: textDraft.reactionTriggerEmojis,
      reactionTriggerDoneEmoji: textDraft.reactionTriggerDoneEmoji.trim() || "DONE",
      botAllowSenders: textDraft.botAllowSenders,
      peerAiSignatureKeywords: textDraft.peerAiSignatureKeywords,
      autoReplyKeywords: textDraft.autoReplyKeywords,
      autoReplySignature: textDraft.autoReplySignature,
      outboundSendSignature: textDraft.outboundSendSignature,
      replyStylePrompt: textDraft.replyStylePrompt,
      customSystemPrompt: textDraft.customSystemPrompt,
    };
  }, [textDraft]);

  const hasUnsavedText = useMemo(() => {
    const p = buildTextPatch();
    return (
      p.defaultWorkspaceCwd !== settings.values.defaultWorkspaceCwd ||
      p.larkxDir !== settings.values.larkxDir ||
      p.larkxHome !== settings.values.larkxHome ||
      p.triggerKeywords !== settings.values.triggerKeywords ||
      p.myDisplayNames !== settings.values.myDisplayNames ||
      p.selfCommandPrefixes !== settings.values.selfCommandPrefixes ||
      p.reactionTriggerEmojis !== settings.values.reactionTriggerEmojis ||
      p.reactionTriggerDoneEmoji !== settings.values.reactionTriggerDoneEmoji ||
      p.botAllowSenders !== settings.values.botAllowSenders ||
      p.peerAiSignatureKeywords !== settings.values.peerAiSignatureKeywords ||
      p.autoReplyKeywords !== settings.values.autoReplyKeywords ||
      p.autoReplySignature !== settings.values.autoReplySignature ||
      p.outboundSendSignature !== settings.values.outboundSendSignature ||
      p.replyStylePrompt !== settings.values.replyStylePrompt ||
      p.customSystemPrompt !== settings.values.customSystemPrompt
    );
  }, [buildTextPatch, settings.values]);

  const parsedSelection = useMemo(() => {
    const raw = (settings.values.defaultProvider || "codex").trim();
    const slashIdx = raw.indexOf("/");
    const providerId = slashIdx > 0 ? raw.slice(0, slashIdx) : raw;
    const modelId = slashIdx > 0 ? raw.slice(slashIdx + 1) : "";
    const entry = providerCatalog.find((p) => p.id === providerId) ?? providerCatalog[0] ?? null;
    const resolvedProviderId = entry?.id ?? providerId;
    const resolvedModelId =
      entry && entry.models.some((m) => m.id === modelId)
        ? modelId
        : (entry?.models.find((m) => m.isDefault)?.id ?? entry?.models[0]?.id ?? modelId);
    return {
      providerId: resolvedProviderId,
      modelId: resolvedModelId,
      entry,
      fullValue: resolvedModelId ? `${resolvedProviderId}/${resolvedModelId}` : resolvedProviderId,
    };
  }, [providerCatalog, settings.values.defaultProvider]);

  useEffect(() => {
    if (!hasUnsavedText || settings.saving || switchingModel) return;
    const timer = setTimeout(() => {
      const nextText = buildTextPatch();
      const cwdChanged = nextText.defaultWorkspaceCwd !== settings.values.defaultWorkspaceCwd;
      void (async () => {
        if (cwdChanged) {
          const isShared = settings.values.sessionMode === "shared";
          const res = await ensureAgent({
            provider: parsedSelection.fullValue,
            cwd: nextText.defaultWorkspaceCwd || undefined,
          });
          if (!res.ok || (isShared && !res.agentId)) {
            if (res.error) toast.error(res.error);
            return;
          }
          const saved = await settings.save(
            {
              ...settings.values,
              ...nextText,
              ...(res.agentId ? { targetAgentId: res.agentId } : {}),
            },
            settings.revision,
          );
          if (saved) {
            toast.show(
              isShared
                ? `工作目录已更新为 ${nextText.defaultWorkspaceCwd || "~"}，飞书助手已生效`
                : `工作目录已更新为 ${nextText.defaultWorkspaceCwd || "~"}，各会话下次来消息自动生效`,
              { variant: "success" },
            );
            void refreshMeta();
          }
          return;
        }
        await settings.save({ ...settings.values, ...nextText }, settings.revision);
      })();
    }, 800);
    return () => clearTimeout(timer);
  }, [
    hasUnsavedText,
    settings,
    switchingModel,
    buildTextPatch,
    ensureAgent,
    parsedSelection.fullValue,
    toast,
    refreshMeta,
  ]);

  const patch = useCallback(
    async (partial: Partial<LarkInboxSettings>) => {
      const ok = await settings.save(
        { ...settings.values, ...buildTextPatch(), ...partial },
        settings.revision,
      );
      if (ok) {
        toast.show("配置已保存", { variant: "success" });
        void refreshMeta();
      } else {
        toast.error(settings.saveError || "保存失败");
      }
    },
    [settings, buildTextPatch, toast, refreshMeta],
  );

  const handleSelectModel = useCallback(
    async (fullProviderModel: string) => {
      if (switchingModel) return;
      setSwitchingModel(true);
      try {
        const isShared = settings.values.sessionMode === "shared";
        const textPatch = buildTextPatch();
        const desiredCwd = textPatch.defaultWorkspaceCwd || undefined;
        const res = await ensureAgent({ provider: fullProviderModel, cwd: desiredCwd });
        if (!res.ok || (isShared && !res.agentId)) {
          toast.error(res.error || "切换模型失败");
          return;
        }
        const applied = res.provider ?? fullProviderModel;
        const ok = await settings.save(
          {
            ...settings.values,
            ...textPatch,
            ...(res.agentId ? { targetAgentId: res.agentId } : {}),
            defaultProvider: applied,
          },
          settings.revision,
        );
        if (ok) {
          toast.show(
            isShared
              ? `已切换飞书助手模型为 ${applied}，立即生效`
              : `已切换默认模型为 ${applied}，各会话下次来消息将自动生效`,
            { variant: "success" },
          );
          void refreshMeta();
        } else {
          toast.error(settings.saveError || "保存模型配置失败");
        }
      } finally {
        setSwitchingModel(false);
      }
    },
    [buildTextPatch, ensureAgent, refreshMeta, settings, switchingModel, toast],
  );

  const channelModes = useMemo(() => resolveChannelModes(settings.values), [settings.values]);
  const dmUsesAllowlist =
    channelModes.dm === "allowlist_auto" ||
    channelModes.dm === "allowlist_confirm" ||
    channelModes.dm === "all_allowlist_auto";
  const groupUsesAllowlist =
    channelModes.group === "allowlist_auto" ||
    channelModes.group === "allowlist_confirm" ||
    channelModes.group === "all_allowlist_auto";
  const dmAutoPolicy = channelModeToAutoReplyPolicy(channelModes.dm);
  const groupAutoPolicy = channelModeToAutoReplyPolicy(channelModes.group);
  const anyAutoReply = dmAutoPolicy !== "off" || groupAutoPolicy !== "off";

  const dmAllowlistEmpty =
    dmUsesAllowlist &&
    !settings.values.dmAllowChatIds.trim() &&
    !settings.values.autoReplySenderIds.trim() &&
    !settings.values.autoReplyChatIds.trim();
  const groupAllowlistEmpty =
    groupUsesAllowlist &&
    !settings.values.groupAllowChatIds.trim() &&
    !settings.values.autoReplyChatIds.trim();

  const selectedGroupAllowChatIds = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of settings.values.groupAllowChatIds.split(/[\n,，]+/)) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }, [settings.values.groupAllowChatIds]);

  const handleChangeChatBinding = useCallback(
    async (chatId: string, chatName: string, binding: ChatWorkspaceBinding | null) => {
      const nextMap = { ...(settings.values.chatWorkspaces ?? {}) };
      if (!binding || (!binding.workspaceId && !binding.agentId && !binding.cwd)) {
        delete nextMap[chatId];
      } else {
        nextMap[chatId] = binding;
      }
      const ok = await settings.save(
        { ...settings.values, ...buildTextPatch(), chatWorkspaces: nextMap },
        settings.revision,
      );
      if (ok) {
        toast.show(
          binding
            ? `已将「${chatName}」绑定到「${binding.label || binding.cwd}」`
            : `已将「${chatName}」恢复为跟随全局默认目录`,
          { variant: "success" },
        );
        void refreshMeta();
      } else {
        toast.error(settings.saveError || "保存工作区绑定失败");
      }
    },
    [buildTextPatch, refreshMeta, settings, toast],
  );

  const debounceOptions = useMemo(
    () =>
      buildNumberSelectOptions(DEBOUNCE_PRESETS, settings.values.debounceSeconds, (n) =>
        n === 0 ? "0 秒（不合批，立即处理）" : n === 8 ? "8 秒（推荐）" : `${n} 秒`,
      ),
    [settings.values.debounceSeconds],
  );

  const maxWaitOptions = useMemo(
    () =>
      buildNumberSelectOptions(MAX_WAIT_PRESETS, settings.values.maxWaitSeconds, (n) =>
        n === 20 ? "20 秒（推荐）" : `${n} 秒`,
      ),
    [settings.values.maxWaitSeconds],
  );

  const idleResetOptions = useMemo(
    () =>
      buildNumberSelectOptions(IDLE_RESET_PRESETS, settings.values.sessionIdleResetMinutes, (n) =>
        n === 0 ? "关闭自动轮换" : n === 25 ? "25 分钟（推荐）" : `${n} 分钟`,
      ),
    [settings.values.sessionIdleResetMinutes],
  );

  const pendingAutoIgnoreOptions = useMemo(
    () =>
      buildNumberSelectOptions(
        PENDING_AUTO_IGNORE_PRESETS,
        settings.values.pendingAutoIgnoreMinutes,
        (n) => {
          if (n === 0) return "关闭自动忽略";
          if (n === 120) return "2 小时（默认）";
          if (n >= 60 && n % 60 === 0) return `${n / 60} 小时`;
          return `${n} 分钟`;
        },
      ),
    [settings.values.pendingAutoIgnoreMinutes],
  );

  const followUpOptions = useMemo(() => {
    const cur = String(settings.values.autoReplyMaxFollowUps);
    if (MAX_FOLLOW_UP_OPTIONS.some((o) => o.value === cur)) {
      return MAX_FOLLOW_UP_OPTIONS;
    }
    return [...MAX_FOLLOW_UP_OPTIONS, { label: `${cur} 轮`, value: cur }];
  }, [settings.values.autoReplyMaxFollowUps]);

  const peerAiMaxRoundsOptions = useMemo(() => {
    const base = [
      { label: "0 轮（遇对方 AI 直接需人工确认）", value: "0" },
      { label: "最多 1 轮", value: "1" },
      { label: "最多 2 轮", value: "2" },
      { label: "最多 3 轮（默认）", value: "3" },
      { label: "最多 5 轮", value: "5" },
    ];
    const cur = String(settings.values.peerAiMaxRounds);
    if (base.some((o) => o.value === cur)) {
      return base;
    }
    return [...base, { label: `最多 ${cur} 轮`, value: cur }];
  }, [settings.values.peerAiMaxRounds]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          gap: 18,
        },
        muted: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        warnText: {
          color: theme.colors.statusWarning,
          fontSize: 12,
          fontWeight: "600",
        },
        subGroupWrap: {
          gap: 10,
        },
        subGroupTitle: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
          paddingHorizontal: 4,
          marginTop: 4,
        },
        promptContainer: {
          paddingHorizontal: 14,
          paddingTop: 10,
          paddingBottom: 14,
          gap: 6,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        },
        promptLabel: {
          fontSize: 13.5,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        promptInput: {
          minHeight: 74,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          paddingVertical: 8,
          fontSize: 13,
          lineHeight: 19,
          textAlignVertical: "top",
        },
      }),
    [theme],
  );

  return (
    <View style={styles.root}>
      {/* 1. 基础连接与助手 */}
      <SettingsSection title="基础连接与助手">
        <SettingsCard>
          <SettingsSwitch
            label="启用飞书收件箱"
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(enabled) => void patch({ enabled })}
          />
          <SettingsRow
            label="飞书连接状态"
            hint={
              status
                ? `${status.listenerDetail} · 游标 #${status.lastCursorId}${
                    status.sessionMode !== "shared" ? ` · 独立会话 ${status.activeChatSessions} 个` : ""
                  }`
                : "正在获取状态..."
            }
          >
            <Text style={styles.muted}>
              {status?.authenticated
                ? `已登录：${status.accountName || status.userId || "OK"}`
                : "未登录（请运行 lark auth qr）"}
            </Text>
          </SettingsRow>
          <ModelPickerRow
            theme={theme}
            providers={providerCatalog}
            value={parsedSelection.fullValue}
            disabled={settings.saving || switchingModel}
            switching={switchingModel}
            onSelect={(full) => void handleSelectModel(full)}
          />
          <SettingsInput
            label="助手工作目录"
            hint="全局默认目录，也可在单个会话顶部单独绑定工作区"
            initialValue={textDraft.defaultWorkspaceCwd}
            placeholder="~"
            onChangeText={(defaultWorkspaceCwd) =>
              setTextDraft((d) => ({ ...d, defaultWorkspaceCwd }))
            }
          />
          {Object.keys(settings.values.chatWorkspaces ?? {}).length > 0 ? (
            <SettingsAction
              label={`已单独绑定工作区的会话（${Object.keys(settings.values.chatWorkspaces).length} 个）`}
              hint={Object.entries(settings.values.chatWorkspaces)
                .map(([cid, b]) => `${b.label || b.cwd || cid}`)
                .join("、")}
              actionLabel="全部重置"
              disabled={settings.saving}
              onPress={() => void patch({ chatWorkspaces: {} })}
            />
          ) : null}
          <SettingsSelect
            label="会话隔离方式"
            value={settings.values.sessionMode}
            options={SESSION_MODE_OPTIONS}
            disabled={settings.saving}
            onValueChange={(sessionMode) => void patch({ sessionMode })}
          />
          <SettingsSelect
            label="默认思考深度"
            value={settings.values.defaultThinkingOptionId}
            options={THINKING_OPTIONS}
            disabled={settings.saving}
            onValueChange={(defaultThinkingOptionId) => void patch({ defaultThinkingOptionId })}
          />
          <SettingsSelect
            label="工具执行权限"
            value={settings.values.defaultPermissionMode}
            options={PERMISSION_MODE_OPTIONS}
            disabled={settings.saving}
            onValueChange={(defaultPermissionMode) => void patch({ defaultPermissionMode })}
          />
          <View style={styles.promptContainer}>
            <Text style={styles.promptLabel}>自定义附加系统提示词（可选）</Text>
            <Text style={styles.muted}>
              自动追加合并到飞书助手 System Prompt 末尾，可补充你的业务背景、本地排查路径/CLI 工具或专属规则
            </Text>
            <TextInput
              multiline
              value={textDraft.customSystemPrompt}
              onChangeText={(customSystemPrompt) =>
                setTextDraft((d) => ({ ...d, customSystemPrompt }))
              }
              placeholder="例如：排查需求进展时先读取指定索引文档或执行只读 CLI；或补充你的团队上下文与约束"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.promptInput}
              editable={!settings.saving}
            />
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* 2. 私聊与群聊策略（私聊/群聊各自独立一组，按所选策略动态展示名单） */}
      <SettingsSection title="私聊与群聊策略">
        <View style={styles.subGroupWrap}>
          {/* 2.1 私聊 */}
          <Text style={styles.subGroupTitle}>私聊</Text>
          <SettingsCard>
            <SettingsSelect
              label="私聊处理方式"
              value={channelModes.dm}
              options={DM_MODE_OPTIONS}
              disabled={settings.saving}
              onValueChange={(nextDm) =>
                void patch(buildChannelModePatch(nextDm, channelModes.group))
              }
            />
            {dmUsesAllowlist ? (
              <>
                {dmAllowlistEmpty ? (
                  <SettingsRow label="私聊白名单尚未添加" hint="请至少添加 1 个私聊或联系人">
                    <Text style={styles.warnText}>待配置</Text>
                  </SettingsRow>
                ) : null}
                <EntityMultiPickerRow
                  theme={theme}
                  kind="chat"
                  chatTypeFilter="p2p"
                  label="私聊白名单"
                  value={settings.values.dmAllowChatIds}
                  disabled={settings.saving}
                  onChange={(dmAllowChatIds) => void patch({ dmAllowChatIds })}
                />
                <EntityMultiPickerRow
                  theme={theme}
                  kind="sender"
                  label="私聊发送者白名单（可选）"
                  value={settings.values.autoReplySenderIds}
                  disabled={settings.saving}
                  onChange={(autoReplySenderIds) => void patch({ autoReplySenderIds })}
                />
              </>
            ) : null}
            {channelModes.dm === "all_auto" ? (
              <EntityMultiPickerRow
                theme={theme}
                kind="chat"
                chatTypeFilter="p2p"
                label="私聊排除名单（改为人工确认）"
                value={settings.values.dmExcludeChatIds}
                disabled={settings.saving}
                onChange={(dmExcludeChatIds) => void patch({ dmExcludeChatIds })}
              />
            ) : null}
          </SettingsCard>

          {/* 2.2 群聊 */}
          <Text style={styles.subGroupTitle}>群聊</Text>
          <SettingsCard>
            <SettingsSelect
              label="群聊处理方式"
              value={channelModes.group}
              options={GROUP_MODE_OPTIONS}
              disabled={settings.saving}
              onValueChange={(nextGroup) =>
                void patch(buildChannelModePatch(channelModes.dm, nextGroup))
              }
            />
            {groupUsesAllowlist ? (
              <>
                {groupAllowlistEmpty ? (
                  <SettingsRow label="群聊白名单尚未添加" hint="请至少添加 1 个群聊">
                    <Text style={styles.warnText}>待配置</Text>
                  </SettingsRow>
                ) : null}
                <EntityMultiPickerRow
                  theme={theme}
                  kind="chat"
                  chatTypeFilter="group"
                  label="群聊白名单"
                  value={settings.values.groupAllowChatIds}
                  disabled={settings.saving}
                  onChange={(groupAllowChatIds) => void patch({ groupAllowChatIds })}
                />
                {selectedGroupAllowChatIds.length > 0 ? (
                  <ChatWorkspaceBindingsList
                    theme={theme}
                    chatIds={selectedGroupAllowChatIds}
                    chatWorkspaces={settings.values.chatWorkspaces ?? {}}
                    defaultWorkspaceCwd={settings.values.defaultWorkspaceCwd}
                    disabled={settings.saving}
                    onChangeBinding={handleChangeChatBinding}
                  />
                ) : null}
              </>
            ) : null}
            {channelModes.group === "all_auto" ? (
              <EntityMultiPickerRow
                theme={theme}
                kind="chat"
                chatTypeFilter="group"
                label="群聊排除名单（改为人工确认）"
                value={settings.values.groupExcludeChatIds}
                disabled={settings.saving}
                onChange={(groupExcludeChatIds) => void patch({ groupExcludeChatIds })}
              />
            ) : null}
          </SettingsCard>

          {settings.values.autoReplyChatIds.trim() || settings.values.autoReplyExcludeChats.trim() ? (
            <SettingsCard>
              {settings.values.autoReplyChatIds.trim() ? (
                <SettingsAction
                  label="旧版混合白名单（仍兼容生效）"
                  hint={settings.values.autoReplyChatIds}
                  actionLabel="清空"
                  disabled={settings.saving}
                  onPress={() => void patch({ autoReplyChatIds: "" })}
                />
              ) : null}
              {settings.values.autoReplyExcludeChats.trim() ? (
                <SettingsAction
                  label="旧版混合排除名单（仍兼容生效）"
                  hint={settings.values.autoReplyExcludeChats}
                  actionLabel="清空"
                  disabled={settings.saving}
                  onPress={() => void patch({ autoReplyExcludeChats: "" })}
                />
              ) : null}
            </SettingsCard>
          ) : null}

          {/* 2.3 AI 决策与防刷屏策略 */}
          {anyAutoReply ? (
            <>
              <Text style={styles.subGroupTitle}>AI 决策与防刷屏</Text>
              <SettingsCard>
                <SettingsSelect
                  label="自动回复判断方式"
                  value={settings.values.autoReplyMode}
                  options={AUTO_REPLY_MODE_OPTIONS}
                  disabled={settings.saving}
                  onValueChange={(autoReplyMode) => void patch({ autoReplyMode })}
                />
                {settings.values.autoReplyMode === "smart" ? (
                  <>
                    <SettingsSelect
                      label="直接回答最低置信度"
                      value={settings.values.autoReplyMinConfidence}
                      options={AUTO_REPLY_CONFIDENCE_OPTIONS}
                      disabled={settings.saving}
                      onValueChange={(autoReplyMinConfidence) =>
                        void patch({ autoReplyMinConfidence })
                      }
                    />
                    <SettingsSwitch
                      label="信息不全时自动前置追问"
                      value={settings.values.autoReplyAllowCollectInfo}
                      disabled={settings.saving}
                      onValueChange={(autoReplyAllowCollectInfo) =>
                        void patch({ autoReplyAllowCollectInfo })
                      }
                    />
                    {settings.values.autoReplyAllowCollectInfo ? (
                      <SettingsSelect
                        label="单会话连续追问上限"
                        value={String(settings.values.autoReplyMaxFollowUps)}
                        options={followUpOptions}
                        disabled={settings.saving}
                        onValueChange={(v) =>
                          void patch({ autoReplyMaxFollowUps: Number(v) || 2 })
                        }
                      />
                    ) : null}
                    <SettingsSwitch
                      label="低置信 / 需拍板时先发转达兜底"
                      hint="默认关闭；关闭时无准确信息不自动回复，仅进收件箱提醒"
                      value={settings.values.autoReplyAllowHandoffAck}
                      disabled={settings.saving}
                      onValueChange={(autoReplyAllowHandoffAck) =>
                        void patch({ autoReplyAllowHandoffAck })
                      }
                    />
                  </>
                ) : null}
              </SettingsCard>

              {/* 2.4 附加限制与署名 */}
              <Text style={styles.subGroupTitle}>附加限制与署名</Text>
              <SettingsCard>
                <SettingsInput
                  label="额外关键词限制（可选）"
                  initialValue={textDraft.autoReplyKeywords}
                  placeholder="逗号分隔，留空不限"
                  onChangeText={(autoReplyKeywords) =>
                    setTextDraft((d) => ({ ...d, autoReplyKeywords }))
                  }
                />
                <SettingsInput
                  label="自动回复末尾署名（AI代答，可选）"
                  initialValue={textDraft.autoReplySignature}
                  placeholder="留空不添加，如：— AI代答"
                  onChangeText={(autoReplySignature) =>
                    setTextDraft((d) => ({ ...d, autoReplySignature }))
                  }
                />
                <SettingsInput
                  label="主动代发末尾署名（AI代发，可选）"
                  initialValue={textDraft.outboundSendSignature}
                  placeholder="留空不添加，如：— AI代发"
                  onChangeText={(outboundSendSignature) =>
                    setTextDraft((d) => ({ ...d, outboundSendSignature }))
                  }
                />
              </SettingsCard>
            </>
          ) : null}
        </View>
      </SettingsSection>

      {/* 3. 消息触发与过滤 */}
      <SettingsSection title="消息触发与过滤">
        <SettingsCard>
          <SettingsSwitch
            label="群聊仅在 @我 时触发"
            value={settings.values.triggerGroupAtOnly}
            disabled={settings.saving}
            onValueChange={(triggerGroupAtOnly) => void patch({ triggerGroupAtOnly })}
          />
          {settings.values.triggerGroupAtOnly ? (
            <SettingsSwitch
              label="群聊续聊自动识别（引用回复 / 5 分钟内紧跟）"
              value={settings.values.triggerGroupFollowUp}
              disabled={settings.saving}
              onValueChange={(triggerGroupFollowUp) => void patch({ triggerGroupFollowUp })}
            />
          ) : null}
          <SettingsSwitch
            label="屏蔽群聊 @所有人 / @all"
            value={settings.values.ignoreAtAll}
            disabled={settings.saving}
            onValueChange={(ignoreAtAll) => void patch({ ignoreAtAll })}
          />
          <SettingsSwitch
            label="自动跳过机器人与告警号"
            value={!settings.values.includeBots}
            disabled={settings.saving}
            onValueChange={(skipBots) => void patch({ includeBots: !skipBots })}
          />
          {!settings.values.includeBots ? (
            <SettingsInput
              label="机器人/智能体白名单（逗号分隔）"
              hint="主动 @ 或提问的智能体会自动放行；此处填写日常也允许触发的机器人姓名或 ID"
              initialValue={textDraft.botAllowSenders}
              placeholder="例如：骆家豪的外接大脑, 7673781639872400347"
              onChangeText={(botAllowSenders) =>
                setTextDraft((d) => ({ ...d, botAllowSenders }))
              }
            />
          ) : null}
          <SettingsSwitch
            label="AI 交互防循环保护（限制连续互刷轮数）"
            hint="纯 AI 连续来回达到上限后暂停自动回复并提醒人工介入，中间有真人回复自动重置"
            value={settings.values.ignorePeerAiReplies}
            disabled={settings.saving}
            onValueChange={(ignorePeerAiReplies) => void patch({ ignorePeerAiReplies })}
          />
          {settings.values.ignorePeerAiReplies ? (
            <>
              <SettingsSelect
                label="纯 AI 交互最多轮数"
                value={String(settings.values.peerAiMaxRounds)}
                options={peerAiMaxRoundsOptions}
                disabled={settings.saving}
                onValueChange={(v) => {
                  const parsed = Number(v);
                  void patch({ peerAiMaxRounds: Number.isFinite(parsed) ? parsed : 3 });
                }}
              />
              <SettingsInput
                label="对方 AI 署名识别关键词（逗号分隔）"
                hint="内置零宽水印自动识别；此处补充对方常见末尾署名"
                initialValue={textDraft.peerAiSignatureKeywords}
                placeholder="助手自动回复, AI 自动回复, AI 分身, 来自 AI, 由 AI"
                onChangeText={(peerAiSignatureKeywords) =>
                  setTextDraft((d) => ({ ...d, peerAiSignatureKeywords }))
                }
              />
            </>
          ) : null}
          <SettingsSwitch
            label="允许自测触发"
            value={settings.values.triggerSelfChatEnabled}
            disabled={settings.saving}
            onValueChange={(triggerSelfChatEnabled) => void patch({ triggerSelfChatEnabled })}
          />
          <SettingsInput
            label="主人召唤指令前缀（逗号分隔，留空关闭）"
            hint="任意群聊/单聊（可先引用消息）以此开头即可召唤 AI"
            initialValue={textDraft.selfCommandPrefixes}
            placeholder="/ai, !ai"
            onChangeText={(selfCommandPrefixes) =>
              setTextDraft((d) => ({ ...d, selfCommandPrefixes }))
            }
          />
          {textDraft.selfCommandPrefixes.trim() ? (
            <SettingsSwitch
              label="触发后自动撤回我的指令消息"
              value={settings.values.selfCommandAutoRecall}
              disabled={settings.saving}
              onValueChange={(selfCommandAutoRecall) => void patch({ selfCommandAutoRecall })}
            />
          ) : null}
          <SettingsSwitch
            label="贴约定表情触发 AI 回复"
            value={settings.values.reactionTriggerEnabled}
            disabled={settings.saving}
            onValueChange={(reactionTriggerEnabled) => void patch({ reactionTriggerEnabled })}
          />
          {settings.values.reactionTriggerEnabled ? (
            <>
              <SettingsInput
                label="触发回复的表情（逗号分隔，默认 OneSecond）"
                hint="任意群聊/单聊给消息贴此表情（OneSecond = 飞书「稍等」）→ AI 接单改为「在做了」→ 完成后改为 DONE"
                initialValue={textDraft.reactionTriggerEmojis}
                placeholder="OneSecond"
                onChangeText={(reactionTriggerEmojis) =>
                  setTextDraft((d) => ({ ...d, reactionTriggerEmojis }))
                }
              />
              <SettingsInput
                label="回复完成后替换成的表情（默认 DONE）"
                hint="AI 回复完成后自动移除触发表情并贴上此表情"
                initialValue={textDraft.reactionTriggerDoneEmoji}
                placeholder="DONE"
                onChangeText={(reactionTriggerDoneEmoji) =>
                  setTextDraft((d) => ({ ...d, reactionTriggerDoneEmoji }))
                }
              />
            </>
          ) : null}
          {settings.values.includeChats.trim() ? (
            <SettingsAction
              label="已配置旧版全局监听白名单"
              hint={settings.values.includeChats}
              actionLabel="清空"
              disabled={settings.saving}
              onPress={() => void patch({ includeChats: "" })}
            />
          ) : null}
          <EntityMultiPickerRow
            theme={theme}
            kind="chat"
            label="屏蔽指定会话（黑名单）"
            value={settings.values.excludeChats}
            disabled={settings.saving}
            onChange={(excludeChats) => void patch({ excludeChats })}
          />
          <EntityMultiPickerRow
            theme={theme}
            kind="sender"
            label="仅监听指定发送者（白名单）"
            value={settings.values.includeSenders}
            disabled={settings.saving}
            onChange={(includeSenders) => void patch({ includeSenders })}
          />
          <EntityMultiPickerRow
            theme={theme}
            kind="sender"
            label="屏蔽指定发送者（黑名单）"
            value={settings.values.excludeSenders}
            disabled={settings.saving}
            onChange={(excludeSenders) => void patch({ excludeSenders })}
          />
          <SettingsInput
            label="触发关键词过滤（可选）"
            initialValue={textDraft.triggerKeywords}
            placeholder="逗号分隔，留空不限"
            onChangeText={(triggerKeywords) => setTextDraft((d) => ({ ...d, triggerKeywords }))}
          />
          <SettingsInput
            label="我的飞书别名（可选）"
            initialValue={textDraft.myDisplayNames}
            placeholder="逗号分隔，辅助识别群里 @我"
            onChangeText={(myDisplayNames) => setTextDraft((d) => ({ ...d, myDisplayNames }))}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 4. 回复语气与发送方式 */}
      <SettingsSection title="回复语气与发送方式">
        <SettingsCard>
          <SettingsSelect
            label="默认回复语气"
            value={settings.values.replyTone}
            options={REPLY_TONE_OPTIONS}
            disabled={settings.saving}
            onValueChange={(replyTone) => void patch({ replyTone })}
          />
          <SettingsSwitch
            label="自动学习我的真人说话风格"
            value={settings.values.learnOwnerStyle}
            disabled={settings.saving}
            onValueChange={(learnOwnerStyle) => void patch({ learnOwnerStyle })}
          />
          <View style={styles.promptContainer}>
            <Text style={styles.promptLabel}>自定义人设 / 口吻提示词（可选）</Text>
            <TextInput
              multiline
              value={textDraft.replyStylePrompt}
              onChangeText={(replyStylePrompt) =>
                setTextDraft((d) => ({ ...d, replyStylePrompt }))
              }
              placeholder="例如：习惯说好嘞、行、我看下，句尾少打句号，别叫对方「您」"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.promptInput}
              editable={!settings.saving}
            />
          </View>
          <SettingsSelect
            label="主会话默认回复方式"
            value={settings.values.replyMode}
            options={REPLY_MODE_OPTIONS}
            disabled={settings.saving}
            onValueChange={(replyMode) => void patch({ replyMode })}
          />
          <SettingsSwitch
            label="话题内消息自动回复到原话题"
            value={settings.values.replyInTopic}
            disabled={settings.saving}
            onValueChange={(replyInTopic) => void patch({ replyInTopic })}
          />
          <SettingsSwitch
            label="群聊回复自动 @ 原发送者"
            value={settings.values.mentionSenderInGroup}
            disabled={settings.saving}
            onValueChange={(mentionSenderInGroup) => void patch({ mentionSenderInGroup })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 4.5 前置小模型路由 */}
      <SettingsSection title="前置小模型路由与省流">
        <SettingsCard>
          <SettingsSwitch
            label="启用前置小模型筛选与路由"
            value={settings.values.preRouterEnabled}
            disabled={settings.saving}
            onValueChange={(preRouterEnabled) => void patch({ preRouterEnabled })}
          />
          {settings.values.preRouterEnabled ? (
            <>
              <SettingsSelect
                label="运行模式"
                value={settings.values.preRouterMode}
                options={PRE_ROUTER_MODE_OPTIONS}
                disabled={settings.saving}
                onValueChange={(preRouterMode) => void patch({ preRouterMode })}
              />
              <SettingsSelect
                label="前置小模型（通过本地 Magpie）"
                value={settings.values.preRouterModel}
                options={PRE_ROUTER_MODEL_OPTIONS}
                disabled={settings.saving}
                onValueChange={(preRouterModel) => void patch({ preRouterModel })}
              />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {/* 5. 高级设置与运维（默认折叠） */}
      <SettingsSection title="高级设置与运维">
        <SettingsCard>
          <SettingsAction
            label={showAdvanced ? "收起高级设置" : "展开高级设置"}
            actionLabel={showAdvanced ? "收起" : "展开"}
            onPress={() => setShowAdvanced((v) => !v)}
          />
          {showAdvanced ? (
            <>
              <SettingsSelect
                label="连发防抖等待"
                value={String(settings.values.debounceSeconds)}
                options={debounceOptions}
                disabled={settings.saving}
                onValueChange={(v) => void patch({ debounceSeconds: Number(v) })}
              />
              <SettingsSelect
                label="合批最长等待"
                value={String(settings.values.maxWaitSeconds)}
                options={maxWaitOptions}
                disabled={settings.saving}
                onValueChange={(v) => void patch({ maxWaitSeconds: Number(v) })}
              />
              <SettingsSelect
                label="独立会话闲置轮换"
                value={String(settings.values.sessionIdleResetMinutes)}
                options={idleResetOptions}
                disabled={settings.saving}
                onValueChange={(v) => void patch({ sessionIdleResetMinutes: Number(v) })}
              />
              <SettingsSelect
                label="待处理草稿超时自动忽略"
                value={String(settings.values.pendingAutoIgnoreMinutes)}
                options={pendingAutoIgnoreOptions}
                disabled={settings.saving}
                onValueChange={(v) => void patch({ pendingAutoIgnoreMinutes: Number(v) })}
              />
              <SettingsSwitch
                label="由插件自动托管 lark listen"
                value={settings.values.autoManageListener}
                disabled={settings.saving}
                onValueChange={(autoManageListener) => void patch({ autoManageListener })}
              />
              <SettingsSelect
                label="飞书区域"
                value={settings.values.region}
                options={REGION_OPTIONS}
                disabled={settings.saving}
                onValueChange={(region) => void patch({ region })}
              />
              <SettingsInput
                label="LarkAgentX 安装目录"
                initialValue={textDraft.larkxDir}
                placeholder="留空自动探测"
                onChangeText={(larkxDir) => setTextDraft((d) => ({ ...d, larkxDir }))}
              />
              <SettingsInput
                label="LARKX_HOME 数据目录"
                initialValue={textDraft.larkxHome}
                placeholder="默认 ~/.larkx"
                onChangeText={(larkxHome) => setTextDraft((d) => ({ ...d, larkxHome }))}
              />
              <SettingsAction
                label="在线校验飞书登录凭证"
                actionLabel="立即校验"
                onPress={() => {
                  void checkAuth({}).then((res) => {
                    setStatus(res.status);
                    toast.show(res.authenticated ? "凭证有效" : `未就绪: ${res.output}`, {
                      variant: res.authenticated ? "success" : "warning",
                    });
                  });
                }}
              />
              <SettingsAction
                label="重启监听进程"
                actionLabel="重启"
                onPress={() => {
                  void controlBridge({ action: "restart_listener" }).then((res) => {
                    setStatus(res.status);
                    toast.show(res.message, { variant: "info" });
                  });
                }}
              />
              <SettingsAction
                label="重置游标到最新消息"
                actionLabel="重置游标"
                onPress={() => {
                  void controlBridge({ action: "reset_cursor" }).then((res) => {
                    setStatus(res.status);
                    toast.show(res.message, { variant: "info" });
                  });
                }}
              />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

export function LarkSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(larkInboxSettings);
  const textStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);

  if (settings.status === "loading") {
    return <Text style={textStyle}>正在加载飞书收件箱配置...</Text>;
  }
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="飞书收件箱">
        <Text style={textStyle}>{settings.error}</Text>
        <SettingsAction label="重新加载" actionLabel="重试" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label="恢复默认配置" actionLabel="重置" onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  }
  return <SettingsEditor settings={settings} theme={theme} />;
}
