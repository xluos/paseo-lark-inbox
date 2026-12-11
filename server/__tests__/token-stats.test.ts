import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { DraftItem } from "../../shared/contracts";
import { computeLarkTokenStats } from "../token-stats";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-lark-token-stats-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeDraft(partial: Partial<DraftItem>): DraftItem {
  return {
    id: partial.id ?? "d1",
    groupKey: partial.groupKey ?? "g1",
    status: partial.status ?? "sent",
    chatId: partial.chatId ?? "chat_1",
    chatName: partial.chatName ?? "张三",
    chatType: partial.chatType ?? "p2p",
    anchor: partial.anchor ?? "",
    latestMsgId: partial.latestMsgId ?? "m1",
    replyMode: partial.replyMode ?? "direct",
    messages: [],
    draftText: partial.draftText ?? "好的",
    reasoning: "",
    suggestedAction: "reply",
    decision: "auto_answer",
    confidence: "high",
    handoffSummary: "",
    needsOwnerFollowUp: false,
    agentId: partial.agentId ?? "agent_1",
    autoReplied: partial.autoReplied ?? true,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    resolvedAt: 1700000000000,
    sentResult: null,
    version: 1,
  };
}

describe("computeLarkTokenStats", () => {
  it("aggregates full antigravity transcripts, codex rollouts, outcome breakdown, and paseo share", () => {
    const root = createTempDir();
    const agentsDir = path.join(root, "agents", "ws1");
    const brainDir = path.join(root, "brain");
    const codexDir = path.join(root, "codex", "2026", "12", "09");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    // 1. Antigravity Lark agent with 2 turns (transcript total > lastUsage)
    const agSid = "ag-session-1";
    writeFileSync(
      path.join(agentsDir, "agent_ag_sent.json"),
      JSON.stringify({
        id: "agent_ag_sent",
        provider: "antigravity",
        title: "飞书 · 张三",
        createdAt: "2026-12-09T01:00:00.000Z",
        labels: { "lark-inbox/assistant": "true", "lark-inbox/chat-id": "chat_dm_1" },
        persistence: {
          metadata: { pluginProviderPersistence: { data: { sessionId: agSid } } },
        },
        lastUsage: { inputTokens: 10, cachedInputTokens: 20, outputTokens: 5 },
      }),
    );
    const agLogDir = path.join(brainDir, agSid, ".system_generated", "logs");
    mkdirSync(agLogDir, { recursive: true });
    writeFileSync(
      path.join(agLogDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-09T01:00:00Z" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-09T01:00:05Z",
          model: "gemini-4-neon-medium",
          input_tokens: 1000,
          cache_read_tokens: 4000,
          output_tokens: 200,
        }),
        JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-09T02:00:00Z" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-09T02:00:05Z",
          model: "gemini-4-neon-medium",
          input_tokens: 500,
          cache_read_tokens: 6000,
          output_tokens: 100,
        }),
      ].join("\n"),
    );

    // 2. Codex Lark agent (ignored only, group chat)
    const codexSid = "codex-session-2";
    writeFileSync(
      path.join(agentsDir, "agent_codex_ignored.json"),
      JSON.stringify({
        id: "agent_codex_ignored",
        provider: "codex",
        title: "飞书 · 研发群",
        createdAt: "2026-12-08T10:00:00.000Z",
        config: { model: "gpt-6.2-sol" },
        labels: { "lark-inbox/assistant": "true", "lark-inbox/chat-id": "chat_grp_1" },
        persistence: { sessionId: codexSid },
      }),
    );
    writeFileSync(
      path.join(codexDir, `rollout-2026-12-08-${codexSid}.jsonl`),
      [
        JSON.stringify({ type: "event_msg", payload: { type: "user_message" } }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 3000,
                cached_input_tokens: 2000,
                output_tokens: 150,
                reasoning_output_tokens: 50,
              },
            },
          },
        }),
      ].join("\n"),
    );

    // 3. Non-Lark agent (for Paseo share calculation)
    const otherSid = "other-session-3";
    writeFileSync(
      path.join(agentsDir, "agent_other.json"),
      JSON.stringify({
        id: "agent_other",
        provider: "antigravity",
        title: "日常开发任务",
        createdAt: "2026-12-09T03:00:00.000Z",
        persistence: {
          metadata: { pluginProviderPersistence: { data: { sessionId: otherSid } } },
        },
      }),
    );
    const otherLogDir = path.join(brainDir, otherSid, ".system_generated", "logs");
    mkdirSync(otherLogDir, { recursive: true });
    writeFileSync(
      path.join(otherLogDir, "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-09T03:00:05Z",
        model: "gemini-4-neon-medium",
        input_tokens: 5000,
        cache_read_tokens: 10000,
        output_tokens: 0,
      }),
    );

    // 4. Standalone pre-router usage log (lightweight model)
    const routerLogPath = path.join(root, "paseo_router_usage.jsonl");
    writeFileSync(
      routerLogPath,
      JSON.stringify({
        ts: "2026-12-09T01:00:00Z",
        model: "deepseek-chat",
        inputTokens: 2000,
        cachedInputTokens: 0,
        outputTokens: 200,
      }) + "\n",
    );

    const report = computeLarkTokenStats({
      paseoAgentsDir: path.join(root, "agents"),
      antigravityBrainDir: brainDir,
      codexSessionsDir: path.join(root, "codex"),
      chatAgentsPath: path.join(root, "nonexistent.json"),
      routerUsagePath: routerLogPath,
      drafts: [
        makeDraft({ id: "d1", agentId: "agent_ag_sent", chatId: "chat_dm_1", chatType: "p2p", status: "sent" }),
        makeDraft({
          id: "d2",
          agentId: "agent_codex_ignored",
          chatId: "chat_grp_1",
          chatName: "研发群",
          chatType: "group",
          status: "ignored",
          autoReplied: false,
        }),
      ],
      now: () => 1700000000000,
    });

    // AG (gemini-4-neon-medium: 1.5/0.15/7.5): 1500*1.5 + 10000*0.15 + 300*7.5 = 6000 / 1e6 = $0.006
    // Codex (codex/gpt-6.2-sol: 1.25/0.125/10): 1000*1.25 + 2000*0.125 + 200*10 = 3500 / 1e6 = $0.0035
    // Pre-router (deepseek-chat: 0.15/0.03/0.6): 2000*0.15 + 200*0.6 = 420 / 1e6 = $0.00042
    // Lark total tokens = 11800 + 3200 + 2200 = 17200; total cost = $0.0099
    assert.equal(report.agentsTotal, 2);
    assert.equal(report.agentsCounted, 2);
    assert.equal(report.otherAgentsCounted, 1);
    assert.equal(report.inputTokens, 4500);
    assert.equal(report.cachedInputTokens, 12000);
    assert.equal(report.outputTokens, 700);
    assert.equal(report.totalTokens, 17200);
    assert.equal(report.turns, 3);
    assert.equal(report.totalCostUsd, 0.0099);

    // Phase breakdown: routingTotal = preRouter ($0.00042) + wastedTriage ($0.0035) = $0.0039
    assert.equal(report.phaseBreakdown.preRouter.calls, 1);
    assert.equal(report.phaseBreakdown.preRouter.totalTokens, 2200);
    assert.equal(report.phaseBreakdown.preRouter.costUsd, 0.0004);
    assert.equal(report.phaseBreakdown.wastedTriage.totalTokens, 3200);
    assert.equal(report.phaseBreakdown.wastedTriage.costUsd, 0.0035);
    assert.equal(report.phaseBreakdown.routingTotal.totalTokens, 5400);
    assert.equal(report.phaseBreakdown.routingTotal.costUsd, 0.0039);
    assert.equal(report.phaseBreakdown.actualReply.totalTokens, 11800);
    assert.equal(report.phaseBreakdown.actualReply.costUsd, 0.006);

    assert.equal(report.outcomeBreakdown.everSent.totalTokens, 11800);
    assert.equal(report.outcomeBreakdown.ignoredOnly.totalTokens, 3200);
    assert.equal(report.chatTypeBreakdown.p2p.totalTokens, 11800);
    assert.equal(report.chatTypeBreakdown.group.totalTokens, 3200);

    assert.deepEqual(
      report.daily.map((d) => d.date),
      ["2026-12-09", "2026-12-08"],
    );
    assert.equal(report.topChats[0]?.chatName, "张三");
    assert.equal(report.topChats[0]?.costUsd, 0.006);
  });
});
