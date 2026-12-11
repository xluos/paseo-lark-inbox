import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { getTokenStatsRpc, type TokenStatsReport } from "../shared/contracts";
import { buildFeishuPalette } from "./feishu-theme";

interface TokenStatsPanelProps {
  theme: PluginTheme;
  compact: boolean;
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatCny(usd: number, rate: number): string {
  const cny = usd * rate;
  if (!Number.isFinite(cny) || cny <= 0) return "¥0.00";
  if (cny < 0.1) return `¥${cny.toFixed(3)}`;
  return `¥${cny.toFixed(1)}`;
}

function formatTime(ts: number): string {
  try {
    const d = new Date(ts);
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return "";
  }
}

export function TokenStatsPanel({ theme, compact }: TokenStatsPanelProps) {
  const palette = useMemo(() => buildFeishuPalette(theme), [theme]);
  const fetchStats = useRpc(getTokenStatsRpc);
  const [report, setReport] = useState<TokenStatsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (forceRefresh: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchStats({ forceRefresh });
        setReport(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [fetchStats],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        scroll: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: compact ? 12 : 20,
          gap: 14,
          maxWidth: 1080,
          width: "100%",
          alignSelf: "center",
        },
        headerRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        },
        headerSub: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
        },
        refreshBtn: {
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: palette.feishuBlueBorder,
          backgroundColor: palette.feishuBlueSoft,
        },
        refreshBtnText: {
          fontSize: 12,
          fontWeight: "600",
          color: palette.feishuBlue,
        },
        kpiGrid: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 10,
        },
        kpiCard: {
          flexGrow: 1,
          flexBasis: compact ? "46%" : "22%",
          minWidth: 160,
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 4,
        },
        kpiLabel: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
        },
        kpiValue: {
          fontSize: 20,
          fontWeight: "700",
          color: theme.colors.foreground,
        },
        kpiMeta: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        card: {
          padding: 14,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        },
        cardTitle: {
          fontSize: 13.5,
          fontWeight: "700",
          color: theme.colors.foreground,
        },
        cardHint: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
        },
        phaseGrid: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 10,
        },
        phaseBox: {
          flexGrow: 1,
          flexBasis: compact ? "100%" : "47%",
          padding: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          gap: 4,
        },
        barTrack: {
          height: 10,
          borderRadius: 5,
          backgroundColor: theme.colors.surface0,
          overflow: "hidden",
          flexDirection: "row",
        },
        barRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        },
        legendRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          flexWrap: "wrap",
        },
        legendItem: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
        dot: {
          width: 8,
          height: 8,
          borderRadius: 4,
        },
        legendText: {
          fontSize: 11.5,
          color: theme.colors.foreground,
        },
        tableHeader: {
          flexDirection: "row",
          alignItems: "center",
          paddingBottom: 6,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 8,
        },
        th: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        tableRow: {
          flexDirection: "row",
          alignItems: "center",
          paddingVertical: 7,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 8,
        },
        cellPrimary: {
          fontSize: 12.5,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        cellNum: {
          fontSize: 12,
          color: theme.colors.foreground,
          textAlign: "right",
        },
        cellMuted: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
          textAlign: "right",
        },
        badge: {
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: palette.feishuBlueSoft,
        },
        badgeText: {
          fontSize: 10,
          fontWeight: "600",
          color: palette.feishuBlue,
        },
        emptyBox: {
          padding: 32,
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
        },
      }),
    [theme, palette, compact],
  );

  if (loading && !report) {
    return (
      <View style={styles.emptyBox}>
        <Text style={styles.cardTitle}>正在聚合飞书回复 Token 与费用...</Text>
        <Text style={styles.cardHint}>读取 Antigravity / Codex 底层完整日志及前置路由记录</Text>
      </View>
    );
  }

  if (error && !report) {
    return (
      <View style={styles.emptyBox}>
        <Text style={styles.cardTitle}>加载 Token 统计失败</Text>
        <Text style={styles.cardHint}>{error}</Text>
        <Pressable onPress={() => void load(true)} style={styles.refreshBtn}>
          <Text style={styles.refreshBtnText}>重试</Text>
        </Pressable>
      </View>
    );
  }

  if (!report) return null;

  const rate = report.usdToCnyRate;
  const cacheHitRate =
    report.inputTokens + report.cachedInputTokens > 0
      ? Math.round((report.cachedInputTokens / (report.inputTokens + report.cachedInputTokens)) * 1000) / 10
      : 0;
  const groupIgnoreRate =
    report.draftSummary.groupTotal > 0
      ? Math.round((report.draftSummary.groupIgnored / report.draftSummary.groupTotal) * 1000) / 10
      : 0;
  const { preRouter, wastedTriage, routingTotal, actualReply } = report.phaseBreakdown;

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      <View style={styles.headerRow}>
        <Text style={styles.headerSub}>
          已统计 {report.agentsCounted}/{report.agentsTotal} 个飞书会话
          {report.agentsMissing > 0 ? `（${report.agentsMissing} 个早期会话无本地日志）` : ""} ·
          参考汇率 1 USD ≈ {rate} CNY · 更新于 {formatTime(report.generatedAt)}
        </Text>
        <Pressable onPress={() => void load(true)} disabled={loading} style={styles.refreshBtn}>
          <Text style={styles.refreshBtnText}>{loading ? "刷新中..." : "刷新统计"}</Text>
        </Pressable>
      </View>

      {/* KPI cards */}
      <View style={styles.kpiGrid}>
        <View style={styles.kpiCard}>
          <Text style={styles.kpiLabel}>估算总费用（公开 API 参考价）</Text>
          <Text style={styles.kpiValue}>
            {formatUsd(report.totalCostUsd)} ({formatCny(report.totalCostUsd, rate)})
          </Text>
          <Text style={styles.kpiMeta}>
            占全部 Paseo ({formatUsd(report.allPaseoCostUsd)}) 的 {report.costShareOfPaseoPercent}%
          </Text>
        </View>
        <View style={styles.kpiCard}>
          <Text style={styles.kpiLabel}>飞书回复总 Token</Text>
          <Text style={styles.kpiValue}>{formatTokens(report.totalTokens)}</Text>
          <Text style={styles.kpiMeta}>
            非缓存 {formatTokens(report.inputTokens)} · 缓存 {formatTokens(report.cachedInputTokens)} (
            {cacheHitRate}%) · 输出 {formatTokens(report.outputTokens)}
          </Text>
        </View>
        <View style={styles.kpiCard}>
          <Text style={styles.kpiLabel}>平均每轮触发成本</Text>
          <Text style={styles.kpiValue}>
            {formatUsd(report.avgCostUsdPerTurn)} ({formatCny(report.avgCostUsdPerTurn, rate)})
          </Text>
          <Text style={styles.kpiMeta}>
            {formatTokens(report.avgTokensPerTurn)} / 轮 · 共 {report.turns} 轮 / {report.steps} 次调用
          </Text>
        </View>
        <View style={styles.kpiCard}>
          <Text style={styles.kpiLabel}>迁移/路由与无效触发占比</Text>
          <Text style={[styles.kpiValue, { color: palette.warnText }]}>
            {routingTotal.costSharePercent}%
          </Text>
          <Text style={styles.kpiMeta}>
            {formatUsd(routingTotal.costUsd)} ({formatCny(routingTotal.costUsd, rate)}) ·{" "}
            {formatTokens(routingTotal.totalTokens)}
          </Text>
        </View>
      </View>

      {/* Two-stage breakdown: Routing/Triage vs Actual Reply */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>迁移/前置路由筛选 vs 后续真实代答消耗</Text>
        <View style={styles.barTrack}>
          <View
            style={{
              flex: Math.max(actualReply.costUsd, 0),
              backgroundColor: theme.colors.statusSuccess,
            }}
          />
          <View
            style={{
              flex: Math.max(preRouter.costUsd, 0),
              backgroundColor: palette.feishuBlue,
            }}
          />
          <View
            style={{
              flex: Math.max(wastedTriage.costUsd, 0),
              backgroundColor: theme.colors.statusWarning,
            }}
          />
        </View>
        <View style={styles.phaseGrid}>
          <View style={styles.phaseBox}>
            <View style={styles.legendItem}>
              <View style={[styles.dot, { backgroundColor: theme.colors.statusWarning }]} />
              <Text style={styles.cellPrimary}>前置路由 / 触发筛选消耗</Text>
            </View>
            <Text style={styles.kpiValue}>
              {formatUsd(routingTotal.costUsd)}{" "}
              <Text style={styles.headerSub}>({formatCny(routingTotal.costUsd, rate)})</Text>
            </Text>
            <Text style={styles.cardHint}>
              占总费用 {routingTotal.costSharePercent}% · 共 {formatTokens(routingTotal.totalTokens)} tokens
            </Text>
            <Text style={styles.cardHint}>
              • 独立前置小模型路由：{formatUsd(preRouter.costUsd)}（{preRouter.calls} 次 ·{" "}
              {formatTokens(preRouter.totalTokens)}）
            </Text>
            <Text style={styles.cardHint}>
              • 主 Agent 纯判定/忽略未发：{formatUsd(wastedTriage.costUsd)}（
              {report.outcomeBreakdown.ignoredOnly.agents} 会话 · {formatTokens(wastedTriage.totalTokens)}）
            </Text>
          </View>
          <View style={styles.phaseBox}>
            <View style={styles.legendItem}>
              <View style={[styles.dot, { backgroundColor: theme.colors.statusSuccess }]} />
              <Text style={styles.cellPrimary}>后续真实代答消耗</Text>
            </View>
            <Text style={styles.kpiValue}>
              {formatUsd(actualReply.costUsd)}{" "}
              <Text style={styles.headerSub}>({formatCny(actualReply.costUsd, rate)})</Text>
            </Text>
            <Text style={styles.cardHint}>
              占总费用 {actualReply.costSharePercent}% · 共 {formatTokens(actualReply.totalTokens)} tokens
            </Text>
            <Text style={styles.cardHint}>
              • 产生发送/回应的会话：{formatUsd(report.outcomeBreakdown.everSent.costUsd)}（
              {report.outcomeBreakdown.everSent.agents} 会话 ·{" "}
              {formatTokens(report.outcomeBreakdown.everSent.totalTokens)}）
            </Text>
            <Text style={styles.cardHint}>
              • 频道分布：群聊 {formatUsd(report.chatTypeBreakdown.group.costUsd)} (忽略率 {groupIgnoreRate}
              %) · 私聊 {formatUsd(report.chatTypeBreakdown.p2p.costUsd)}
            </Text>
          </View>
        </View>
      </View>

      {/* Daily breakdown */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>按天消耗与费用（北京时间）</Text>
        <View style={styles.tableHeader}>
          <Text style={[styles.th, { flex: 1.2 }]}>日期</Text>
          <Text style={[styles.th, { flex: 0.6, textAlign: "right" }]}>轮数</Text>
          <Text style={[styles.th, { flex: 1, textAlign: "right" }]}>总 Token</Text>
          {!compact ? <Text style={[styles.th, { flex: 0.9, textAlign: "right" }]}>路由/筛选</Text> : null}
          {!compact ? <Text style={[styles.th, { flex: 0.9, textAlign: "right" }]}>真实代答</Text> : null}
          <Text style={[styles.th, { flex: 1.2, textAlign: "right" }]}>合计费用</Text>
        </View>
        {report.daily.length === 0 ? (
          <Text style={styles.cardHint}>暂无每日记录</Text>
        ) : (
          report.daily.map((row) => (
            <View key={row.date} style={styles.tableRow}>
              <Text style={[styles.cellPrimary, { flex: 1.2 }]}>{row.date}</Text>
              <Text style={[styles.cellMuted, { flex: 0.6 }]}>{row.turns}</Text>
              <Text style={[styles.cellNum, { flex: 1 }]}>{formatTokens(row.totalTokens)}</Text>
              {!compact ? (
                <Text style={[styles.cellMuted, { flex: 0.9 }]}>{formatUsd(row.routingCostUsd)}</Text>
              ) : null}
              {!compact ? (
                <Text style={[styles.cellMuted, { flex: 0.9 }]}>{formatUsd(row.replyCostUsd)}</Text>
              ) : null}
              <Text style={[styles.cellPrimary, { flex: 1.2, textAlign: "right" }]}>
                {formatUsd(row.costUsd)} ({formatCny(row.costUsd, rate)})
              </Text>
            </View>
          ))
        )}
      </View>

      {/* Model breakdown & pricing reference */}
      {report.byModel.length > 0 ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>按模型分布与公开参考单价（USD / 1M tokens）</Text>
          {report.byModel.map((m) => (
            <View key={m.model} style={styles.tableRow}>
              <View style={{ flex: 1.8, gap: 2 }}>
                <Text style={styles.cellPrimary}>{m.model}</Text>
                <Text style={styles.cardHint}>
                  {m.pricingTier}：输入 ${m.inputRatePer1M} / 缓存 ${m.cachedRatePer1M} / 输出 $
                  {m.outputRatePer1M}
                </Text>
              </View>
              <View style={{ flex: 1.2, alignItems: "flex-end", gap: 2 }}>
                <Text style={styles.cellPrimary}>
                  {formatUsd(m.costUsd)} ({formatCny(m.costUsd, rate)})
                </Text>
                <Text style={styles.cardHint}>
                  {formatTokens(m.totalTokens)}（入 {formatTokens(m.inputTokens)} / 缓{" "}
                  {formatTokens(m.cachedInputTokens)} / 出 {formatTokens(m.outputTokens)}）
                </Text>
              </View>
            </View>
          ))}
        </View>
      ) : null}

      {/* Top chats */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>费用 Top {report.topChats.length} 会话</Text>
        <View style={styles.tableHeader}>
          <Text style={[styles.th, { flex: 2.1 }]}>会话</Text>
          <Text style={[styles.th, { flex: 0.6, textAlign: "right" }]}>轮数</Text>
          {!compact ? <Text style={[styles.th, { flex: 1, textAlign: "right" }]}>总 Token</Text> : null}
          <Text style={[styles.th, { flex: 1.2, textAlign: "right" }]}>估算费用</Text>
        </View>
        {report.topChats.map((chat) => (
          <View key={chat.chatId} style={styles.tableRow}>
            <View style={{ flex: 2.1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
              <Text style={styles.cellPrimary} numberOfLines={1}>
                {chat.chatName}
              </Text>
              {chat.chatType !== "unknown" ? (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>{chat.chatType === "p2p" ? "私聊" : "群"}</Text>
                </View>
              ) : null}
            </View>
            <Text style={[styles.cellMuted, { flex: 0.6 }]}>{chat.turns}</Text>
            {!compact ? (
              <Text style={[styles.cellNum, { flex: 1 }]}>{formatTokens(chat.totalTokens)}</Text>
            ) : null}
            <Text style={[styles.cellPrimary, { flex: 1.2, textAlign: "right" }]}>
              {formatUsd(chat.costUsd)} ({formatCny(chat.costUsd, rate)})
            </Text>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}
