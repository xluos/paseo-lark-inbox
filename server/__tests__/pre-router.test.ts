import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import {
  appendRouterUsageRecord,
  parsePreRouterJson,
  runPreRouter,
  shouldApplyPreRouterDecision,
  type PreRouterInput,
} from "../pre-router";
import { DraftStore } from "../store";
import { computeLarkTokenStats } from "../token-stats";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-lark-pre-router-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeInput(partial: Partial<PreRouterInput> = {}): PreRouterInput {
  return {
    chatId: "chat_1",
    chatName: "研发群",
    chatType: "group",
    anchor: "",
    followUpReason: null,
    incomingMessages: [
      {
        msgId: "m1",
        senderId: "u1",
        senderName: "张三",
        content: "好的收到",
        timestamp: 1700000000,
        atMe: false,
      },
    ],
    recentTimeline: [],
    inflightDraft: null,
    candidates: [
      {
        agentId: "agent_origin_1",
        kind: "outbound_inquiry",
        title: "主动提问回流 · 研发群",
        summary: "问一下发布窗口",
      },
    ],
    ...partial,
  };
}

describe("pre-router decision parsing, gating, execution, and usage logging", () => {
  it("parses clean and fenced JSON and rejects unknown targetAgentId", () => {
    const validIds = new Set(["agent_origin_1"]);

    const ok1 = parsePreRouterJson(
      '{"action":"ignore","targetAgentId":null,"confidence":"high","reason":"纯寒暄收尾"}',
      validIds,
    );
    assert.equal(ok1.ok, true);
    assert.equal(ok1.action, "ignore");
    assert.equal(ok1.confidence, "high");

    const ok2 = parsePreRouterJson(
      '```json\n{"action":"route_to_agent","targetAgentId":"agent_origin_1","confidence":"high","reason":"回复发布窗口"}\n```',
      validIds,
    );
    assert.equal(ok2.ok, true);
    assert.equal(ok2.action, "route_to_agent");
    assert.equal(ok2.targetAgentId, "agent_origin_1");

    // Hallucinated agentId falls back to route_default
    const invalidTarget = parsePreRouterJson(
      '{"action":"route_to_agent","targetAgentId":"agent_hallucinated","confidence":"high","reason":"guess"}',
      validIds,
    );
    assert.equal(invalidTarget.action, "route_default");
    assert.equal(invalidTarget.targetAgentId, null);

    // Malformed JSON fails open
    const bad = parsePreRouterJson("not json", validIds);
    assert.equal(bad.ok, false);
    assert.equal(bad.action, "route_default");
  });

  it("enforces shadow/active mode and confidence thresholds", () => {
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "ignore", confidence: "high", targetAgentId: null },
        { mode: "shadow", isGroupFollowUp: false },
      ),
      false,
    );
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "ignore", confidence: "medium", targetAgentId: null },
        { mode: "active", isGroupFollowUp: false },
      ),
      false,
    );
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "ignore", confidence: "medium", targetAgentId: null },
        { mode: "active", isGroupFollowUp: true },
      ),
      true,
    );
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "cancel_inflight_and_ignore", confidence: "high", targetAgentId: null },
        { mode: "active", isGroupFollowUp: false },
      ),
      true,
    );
    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "route_to_agent", confidence: "high", targetAgentId: "agent_origin_1" },
        { mode: "active", isGroupFollowUp: false },
      ),
      true,
    );
  });

  it("calls OpenAI-compatible endpoint, extracts usage, and logs to router usage file", async () => {
    const dir = createTempDir();
    const routerLog = path.join(dir, "paseo_router_usage.jsonl");
    const defaults = larkInboxSettings.schema.parse({});

    const decision = await runPreRouter(makeInput(), defaults, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '{"action":"cancel_inflight_and_ignore","targetAgentId":null,"confidence":"high","reason":"对方已表示解决"}',
                },
              },
            ],
            usage: {
              prompt_tokens: 1500,
              completion_tokens: 80,
              prompt_tokens_details: { cached_tokens: 500 },
            },
          }),
      }),
    });

    assert.equal(decision.ok, true);
    assert.equal(decision.action, "cancel_inflight_and_ignore");
    assert.equal(decision.usage.inputTokens, 1000);
    assert.equal(decision.usage.cachedInputTokens, 500);
    assert.equal(decision.usage.outputTokens, 80);

    appendRouterUsageRecord(routerLog, {
      ts: Date.now(),
      chatId: "chat_1",
      chatName: "研发群",
      model: defaults.preRouterModel,
      mode: "active",
      action: decision.action,
      confidence: decision.confidence,
      targetAgentId: decision.targetAgentId,
      applied: true,
      reason: decision.reason,
      inputTokens: decision.usage.inputTokens,
      cachedInputTokens: decision.usage.cachedInputTokens,
      outputTokens: decision.usage.outputTokens,
      latencyMs: decision.latencyMs,
    });

    const stats = computeLarkTokenStats({
      paseoAgentsDir: path.join(dir, "empty_agents"),
      routerUsagePath: routerLog,
      drafts: [],
    });
    assert.equal(stats.phaseBreakdown.preRouter.calls, 1);
    assert.equal(stats.phaseBreakdown.preRouter.totalTokens, 1580);
    assert.ok(stats.phaseBreakdown.preRouter.costUsd > 0);
  });

  it("fails open to route_default on HTTP error", async () => {
    const defaults = larkInboxSettings.schema.parse({});
    const decision = await runPreRouter(makeInput(), defaults, {
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        text: async () => "service unavailable",
      }),
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.action, "route_default");
  });

  it("supports multi-turn read-only tool calling and accumulates token usage", async () => {
    const defaults = larkInboxSettings.schema.parse({});
    let round = 0;

    const decision = await runPreRouter(
      makeInput({
        candidates: [],
        incomingMessages: [
          {
            msgId: "m2",
            senderId: "u2",
            senderName: "王五",
            content: "账单那个发布单我已经合了，你看下",
            timestamp: 1700000100,
            atMe: true,
          },
        ],
      }),
      defaults,
      {
        toolHandlers: {
          listActiveSessions: ({ query }) => ({
            text: `[active_workspace] agentId=fg_starlight_1 | title=账单接入发布 | query=${query || ""}`,
            agentIds: ["fg_starlight_1"],
          }),
          readSessionBrief: ({ agentId }) => `会话 ${agentId}: 正在跟进账单接入发布单上线`,
        },
        fetchImpl: async () => {
          round += 1;
          if (round === 1) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  choices: [
                    {
                      finish_reason: "tool_calls",
                      message: {
                        content: null,
                        tool_calls: [
                          {
                            id: "call_1",
                            type: "function",
                            function: { name: "list_active_sessions", arguments: '{"query":"账单"}' },
                          },
                        ],
                      },
                    },
                  ],
                  usage: { prompt_tokens: 700, completion_tokens: 40 },
                }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      content:
                        '{"action":"route_to_agent","targetAgentId":"fg_starlight_1","confidence":"high","reason":"匹配正在跟进的账单发布会话"}',
                    },
                  },
                ],
                usage: {
                  prompt_tokens: 900,
                  completion_tokens: 55,
                  prompt_tokens_details: { cached_tokens: 600 },
                },
              }),
          };
        },
      },
    );

    assert.equal(decision.ok, true);
    assert.equal(decision.toolCalls, 1);
    assert.equal(decision.action, "route_to_agent");
    assert.equal(decision.targetAgentId, "fg_starlight_1");
    assert.equal(decision.usage.inputTokens, 700 + 300);
    assert.equal(decision.usage.cachedInputTokens, 600);
    assert.equal(decision.usage.outputTokens, 95);
  });

  it("returns cancelled processing agentIds when owner manually replies", () => {
    const dir = createTempDir();
    const store = new DraftStore(path.join(dir, "state.json"));
    store.upsertProcessing({
      chatId: "chat_dm_1",
      chatName: "李四",
      chatType: "p2p",
      anchor: "",
      latestMsgId: "msg_1",
      replyMode: "direct",
      messages: [
        { msgId: "msg_1", senderId: "u2", senderName: "李四", content: "在吗", timestamp: 100, atMe: false },
      ],
      agentId: "bg_agent_running_1",
    });

    const res = store.dismissSupersededByOwnerReplyDetailed("chat_dm_1", "", "");
    assert.equal(res.count, 1);
    assert.deepEqual(res.cancelledProcessingAgentIds, ["bg_agent_running_1"]);
    assert.equal(store.pendingCount(), 0);
  });
});
