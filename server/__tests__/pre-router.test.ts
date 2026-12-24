import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import {
  appendRouterUsageRecord,
  buildPreRouterMessages,
  evaluateFastPreRouterRule,
  extractOwnerUserMessageSummary,
  isInjectedFeishuRelayTurn,
  isOwnerActiveRecently,
  isPureAckOrChatterText,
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

  it("fast-path intercepts pure ack/emoji short messages without blocking real questions or inflight drafts", () => {
    assert.equal(isPureAckOrChatterText("好的收到"), true);
    assert.equal(isPureAckOrChatterText("高效！"), true);
    assert.equal(isPureAckOrChatterText("是这样的"), true);
    assert.equal(isPureAckOrChatterText("👌👍"), true);
    assert.equal(isPureAckOrChatterText("哈哈哈"), true);

    // Must not intercept questions, links, media, or substantive statements
    assert.equal(isPureAckOrChatterText("好的？"), false);
    assert.equal(isPureAckOrChatterText("https://example.com"), false);
    assert.equal(isPureAckOrChatterText("[图片] imageKey=abc"), false);
    assert.equal(isPureAckOrChatterText("线上报错了你看看"), false);

    const fastHit = evaluateFastPreRouterRule(
      makeInput({
        chatType: "p2p",
        incomingMessages: [
          { msgId: "m1", senderId: "u1", senderName: "马羽", content: "高效", timestamp: 1700000000, atMe: false },
        ],
      }),
    );
    assert.equal(fastHit?.action, "ignore");
    assert.equal(fastHit?.confidence, "high");

    // Bypass fast rule if inflightDraft exists, quoted message exists, or @me is present
    assert.equal(
      evaluateFastPreRouterRule(
        makeInput({
          inflightDraft: { draftId: "d1", status: "processing", agentId: "a1", summary: "working" },
        }),
      ),
      null,
    );
    assert.equal(
      evaluateFastPreRouterRule(
        makeInput({
          quotedMessages: [{ msgId: "q1", senderName: "我", content: "发一下链接" }],
        }),
      ),
      null,
    );
    assert.equal(
      evaluateFastPreRouterRule(
        makeInput({
          incomingMessages: [
            { msgId: "m1", senderId: "u1", senderName: "张三", content: "好的", timestamp: 1700000000, atMe: true },
          ],
        }),
      ),
      null,
    );
  });

  it("detects recent owner activity, injects hint into prompt, and allows medium-confidence ignore", () => {
    const activeInput = makeInput({
      chatType: "p2p",
      recentTimeline: [
        { msgId: "o1", senderName: "我", direction: "out", content: "重启下试试", createTime: 1700000000 },
      ],
      incomingMessages: [
        { msgId: "m1", senderId: "u1", senderName: "胡雅蓉", content: "重启了还是不行好烦", timestamp: 1700000090, atMe: false },
      ],
    });
    assert.equal(isOwnerActiveRecently(activeInput), true);
    const msgs = buildPreRouterMessages(activeInput);
    assert.ok(msgs[1].content.includes("主人于 90 秒前刚亲自在此会话发言"));

    assert.equal(
      shouldApplyPreRouterDecision(
        { ok: true, action: "ignore", confidence: "medium", targetAgentId: null },
        { mode: "active", isGroupFollowUp: false, isOwnerActiveRecently: true },
      ),
      true,
    );

    // Stale owner message (>5m ago) should not count as active recently
    const staleInput = makeInput({
      chatType: "p2p",
      recentTimeline: [
        { msgId: "o1", senderName: "我", direction: "out", content: "早安", createTime: 1700000000 },
      ],
      incomingMessages: [
        { msgId: "m1", senderId: "u1", senderName: "胡雅蓉", content: "帮我看下这个", timestamp: 1700001000, atMe: false },
      ],
    });
    assert.equal(isOwnerActiveRecently(staleInput), false);
  });

  it("sends reasoning_effort=low and gracefully downgrades on HTTP 400", async () => {
    const defaults = larkInboxSettings.schema.parse({});
    const bodies: Array<Record<string, unknown>> = [];
    const decision = await runPreRouter(makeInput(), defaults, {
      fetchImpl: async (_url, init) => {
        const parsedBody = JSON.parse(init?.body || "{}") as Record<string, unknown>;
        bodies.push(parsedBody);
        if ("reasoning_effort" in parsedBody) {
          return { ok: false, status: 400, text: async () => "unsupported parameter: reasoning_effort" };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [
                { message: { content: '{"action":"ignore","targetAgentId":null,"confidence":"high","reason":"纯收尾"}' } },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            }),
        };
      },
    });
    assert.equal(decision.ok, true);
    assert.equal(decision.action, "ignore");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].reasoning_effort, "low");
    assert.equal(bodies[0].max_tokens, 1024);
    assert.equal("reasoning_effort" in bodies[1], false);
  });

  it("extractOwnerUserMessageSummary skips injected Feishu relay turns and preserves owner instructions", () => {
    assert.equal(
      isInjectedFeishuRelayTurn(
        '收到一条新的飞书消息，请结合上下文起草回复并提交到「飞书收件箱」待主人确认：\n\n<feishu_messages count="1"></feishu_messages>',
      ),
      true,
    );
    assert.equal(
      isInjectedFeishuRelayTurn(
        '你之前通过飞书向「梁嘉成」（chat_id=123）发送的消息收到了新回复：\n<original_inquiry sent_msg_id="1">hi</original_inquiry>',
      ),
      true,
    );
    assert.equal(isInjectedFeishuRelayTurn("用方案B，浏览态把tab隐藏，看基座支不支持"), false);

    const summary = extractOwnerUserMessageSummary([
      { item: { type: "user_message", text: "用方案B，你这边能区分出来是那种浏览态的话，就把这个tab隐藏了，看一下现在的插件基座支不支持这种能力" } },
      { item: { type: "assistant_message", text: "好的，我查下代码" } },
      { item: { type: "user_message", text: "那先优化我们的插件提示吧，然后在预览态的时候相关按钮都禁用" } },
      {
        item: {
          type: "user_message",
          text: '收到一条新的飞书消息，请结合上下文起草回复并提交到「飞书收件箱」待主人确认：\n\n<feishu_messages count="1"><feishu_message>🧭 收到，正在分拣…</feishu_message></feishu_messages>',
        },
      },
    ]);

    assert.equal(summary.includes("收到一条新的飞书消息"), false);
    assert.equal(summary.includes("浏览态"), true);
    assert.equal(summary.includes("插件基座支不支持"), true);
    assert.equal(summary.includes("预览态"), true);
  });

  it("includes AI placeholder receipt ignore rule and anti-keyword-guess guard in triage prompt", () => {
    const msgs = buildPreRouterMessages(
      makeInput({
        candidates: [
          {
            agentId: "agent-active",
            kind: "recent_chat_session",
            title: "XAgent反馈群：查看自动检查话题",
            summary: "cwd=/tmp/xagent (idle)",
            lastActiveAgeLabel: "3分钟前",
            lastUserMessage:
              "那先优化我们的插件提示吧，然后在预览态的时候相关按钮都禁用 / 用方案B，你这边能区分出来是那种浏览态的话，就把这个tab隐藏了，看一下现在的插件基座支不支持这种能力",
            sameChatAffinity: {
              totalInteractions: 1,
              outboundCount: 0,
              replyCount: 0,
              routedCount: 1,
              ageLabel: "3分钟前",
              isMostRecent: true,
              isMostFrequent: true,
            },
          },
        ],
      }),
      true,
    );
    assert.ok(msgs[0].content.includes("对方 AI 助手的过渡态占位回执"));
    assert.ok(msgs[0].content.includes("严禁仅凭标题关键词望文生义"));
    assert.ok(msgs[1].content.includes("插件基座支不支持"));
  });
});
