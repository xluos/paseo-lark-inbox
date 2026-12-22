import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { LarkMessageBridge, resolveRecommendedReplyMode } from "../bridge";
import { parsePullReactionsResponse } from "../lark-cli";
import { buildPreRouterMessages, runPreRouter, type PreRouterInput } from "../pre-router";
import { DraftStore } from "../store";
import { createLarkAgentTools } from "../tools";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-lark-reaction-guard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("owner reaction detection, topic dedupe, and widened pre-router limits", () => {
  it("parses PullReactionsRequest selfReactionStatus and messageReactions fallback", () => {
    const payload = JSON.stringify({
      messageReactions: [
        {
          messageId: "m_fallback",
          reactions: [
            {
              type: "THUMBSUP",
              count: 1,
              udpateTimes: { "6908543106031845378": 1796885978 },
            },
          ],
        },
      ],
      selfReactionStatus: [
        {
          userId: "6908543106031845378",
          messageId: "m_active",
          reactionType: "OK",
          isCancelled: false,
          nanoUpdateTime: 1796888979140794944,
        },
        {
          userId: "6908543106031845378",
          messageId: "m_cancelled",
          reactionType: "OK",
          isCancelled: true,
          nanoUpdateTime: 1796888979140794944,
        },
      ],
    });

    const parsed = parsePullReactionsResponse(payload, "6908543106031845378");
    assert.equal(parsed.m_active?.length, 1);
    assert.equal(parsed.m_active[0].reactionType, "OK");
    assert.equal(parsed.m_active[0].updateTimeSec, 1796888979);
    assert.equal(parsed.m_cancelled, undefined);
    assert.equal(parsed.m_fallback?.length, 1);
    assert.equal(parsed.m_fallback[0].reactionType, "THUMBSUP");
  });

  it("blocks auto-reply in lark_upsert_draft when owner already reacted with an emoji", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      dmMode: "all_auto",
      autoReplyMinConfidence: "high",
    });

    const store = new DraftStore(path.join(dir, "state.json"));
    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      dispatchToChat: async () => ({ ok: true, agentId: "a1", output: "ok" }),
      onStatusChange: () => {},
    });

    // Seed recent batch and processing draft
    const batch = {
      groupKey: "chat_dm_1::root",
      chatId: "chat_dm_1",
      chatName: "马羽",
      chatType: "p2p" as const,
      anchor: "",
      latestMsgId: "msg_100",
      recommendedReplyMode: "quote" as const,
      messages: [
        {
          msgId: "msg_100",
          senderId: "peer_1",
          senderName: "马羽",
          content: "可以问问徐秋俞",
          timestamp: 1796886360,
          atMe: false,
        },
      ],
      dispatchedAt: Date.now(),
    };
    (bridge as unknown as { recentBatches: Map<string, typeof batch> }).recentBatches.set(
      batch.groupKey,
      batch,
    );
    store.upsertProcessing({
      chatId: batch.chatId,
      chatName: batch.chatName,
      chatType: batch.chatType,
      anchor: "",
      latestMsgId: "msg_100",
      replyMode: "quote",
      messages: batch.messages,
      agentId: "agent_bg_1",
    });

    let sendCalled = false;
    let reactCalled = false;
    const tools = createLarkAgentTools({
      server: {
        notifications: { push: () => {} },
      } as unknown as Parameters<typeof createLarkAgentTools>[0]["server"],
      getSettings: () => settings,
      store,
      bridge,
      sendReply: async () => {
        sendCalled = true;
        return { ok: true, output: "ok", msgId: "sent_1" };
      },
      addReaction: async () => {
        reactCalled = true;
        return { ok: true, output: "ok" };
      },
      pullSelfReactions: async () => ({
        ok: true,
        byMessageId: {
          msg_100: [{ messageId: "msg_100", reactionType: "OK", updateTimeSec: 1796886381 }],
        },
      }),
    });

    const upsert = tools.find((t) => t.name === "lark_upsert_draft");
    assert.ok(upsert);
    const res = await upsert.execute(
      {
        chatId: "chat_dm_1",
        anchor: "",
        latestMsgId: "msg_100",
        draftText: "好嘞 我去问下秋俞",
        reasoning: "test",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
      },
      { agent: { id: "agent_bg_1" } } as unknown as Parameters<typeof upsert.execute>[1],
    );

    assert.equal(sendCalled, false);
    assert.equal(reactCalled, false);
    assert.equal((res.structuredContent as { status?: string })?.status, "superseded_by_owner_reaction");
    const drafts = store.list();
    assert.equal(drafts[0]?.status, "ignored");
  });

  it("uses fast preRouterTimeoutMs default (20s) with wide max, reasoning_effort=low, and reports timeout clearly", async () => {
    const defaults = larkInboxSettings.schema.parse({});
    assert.equal(defaults.preRouterTimeoutMs, 20000);

    const wide = larkInboxSettings.schema.parse({ preRouterTimeoutMs: 90000 });
    assert.equal(wide.preRouterTimeoutMs, 90000);

    const captured: { payload?: Record<string, unknown> } = {};
    const input: PreRouterInput = {
      chatId: "c1",
      chatName: "研发群",
      chatType: "group",
      anchor: "root_1",
      followUpReason: null,
      incomingMessages: [
        {
          msgId: "m2",
          senderId: "u2",
          senderName: "王伟",
          content: "@张明 这个不是在我们平台发的吧",
          timestamp: 1796888843,
          atMe: true,
        },
      ],
      recentTimeline: [
        {
          msgId: "m3",
          anchor: "root_1",
          senderName: "张明",
          direction: "out",
          content: "@王伟 盖亚发的？",
          createTime: 1796888887,
        },
      ],
      inflightDraft: null,
      candidates: [],
    };

    const msgs = buildPreRouterMessages(input, false);
    assert.match(msgs[0].content, /主人已亲自回复/);
    assert.match(msgs[1].content, /anchor=root_1/);

    const decision = await runPreRouter(
      input,
      {
        preRouterEndpoint: "http://127.0.0.1:3425/v1",
        preRouterModel: "deepseek-chat",
        preRouterApiKey: "",
        preRouterTimeoutMs: 45000,
      },
      {
        fetchImpl: async (_url, init) => {
          captured.payload = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '{"action":"ignore","targetAgentId":null,"confidence":"high","reason":"主人已在话题中亲自回复"}',
                    },
                  },
                ],
              }),
          };
        },
      },
    );

    assert.equal(captured.payload?.max_tokens, 1024);
    assert.equal(captured.payload?.reasoning_effort, "low");
    assert.equal(decision.ok, true);
    assert.equal(decision.action, "ignore");

    // Verify AbortError produces a descriptive timeout reason
    const timeoutDecision = await runPreRouter(
      input,
      {
        preRouterEndpoint: "http://127.0.0.1:3425/v1",
        preRouterModel: "deepseek-chat",
        preRouterApiKey: "",
        preRouterTimeoutMs: 45000,
      },
      {
        fetchImpl: async () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          throw err;
        },
      },
    );
    assert.equal(timeoutDecision.ok, false);
    assert.match(timeoutDecision.reason, /^router timeout after \d+ms$/);
  });

  it("keeps quote replyMode in normal groups with anchor, uses thread only for topic_group, and passes quoteMsgId in lark_ask_chat", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      replyMode: "quote",
      replyInTopic: true,
    });

    const baseMsg = {
      id: 1,
      msgId: "msg_new",
      chatId: "chat_grp_1",
      chatName: "研发群",
      chatType: "group" as const,
      chatTypeNum: 2,
      scope: "topic",
      anchor: "msg_old_root",
      rootId: "msg_old_root",
      parentId: "msg_prev",
      senderId: "u1",
      senderName: "胡雅蓉",
      msgType: 4,
      msgTypeName: "TEXT",
      content: "看下这个",
      contentData: "",
      position: 10,
      createTime: 1796888000,
      direction: "in" as const,
      atMe: true,
      atMeDirect: true,
      atAll: false,
      mentionsOthers: false,
    };

    // Normal group with quoted root_id -> stays "quote", does NOT force "thread"
    assert.equal(resolveRecommendedReplyMode(settings, baseMsg), "quote");
    // True topic_group with anchor -> uses "thread"
    assert.equal(
      resolveRecommendedReplyMode(settings, { ...baseMsg, chatType: "topic_group", chatTypeNum: 3 }),
      "thread",
    );

    const store = new DraftStore(path.join(dir, "state.json"));
    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      dispatchToChat: async () => ({ ok: true, agentId: "a1", output: "ok" }),
      onStatusChange: () => {},
    });

    const sentCalls: Array<{ replyMode: string; anchor?: string; quoteMsgId?: string }> = [];
    const tools = createLarkAgentTools({
      server: { notifications: { send: async () => {} } } as unknown as Parameters<typeof createLarkAgentTools>[0]["server"],
      getSettings: () => settings,
      store,
      bridge,
      sendReply: async (_paths, _region, req) => {
        sentCalls.push({
          replyMode: req.replyMode,
          anchor: req.anchor,
          quoteMsgId: req.quoteMsgId,
        });
        return { ok: true, output: "ok", msgId: "sent_q1" };
      },
    });

    const askChat = tools.find((t) => t.name === "lark_ask_chat");
    assert.ok(askChat);
    await askChat.execute(
      {
        chatId: "chat_grp_1",
        chatType: "group",
        text: "查清楚了 是泳道没部署对",
        replyMode: "quote",
        quoteMsgId: "7717589115352386739",
        anchor: "7717571849948826904",
        trackReply: false,
        reason: "test quote",
      },
      { agent: { id: "agent_1" } } as unknown as Parameters<typeof askChat.execute>[1],
    );

    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].replyMode, "quote");
    assert.equal(sentCalls[0].quoteMsgId, "7717589115352386739");
    assert.equal(sentCalls[0].anchor, undefined);

    // Even if an agent explicitly passes replyMode="thread" in a normal group, downgrade to quote
    await askChat.execute(
      {
        chatId: "chat_grp_1",
        chatType: "group",
        text: "补上了 FLOW_HELP 已推 !126",
        replyMode: "thread",
        anchor: "7717888723886574522",
        trackReply: true,
        reason: "test thread downgrade",
      },
      { agent: { id: "agent_1" } } as unknown as Parameters<typeof askChat.execute>[1],
    );
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1].replyMode, "quote");
    assert.equal(sentCalls[1].quoteMsgId, "7717888723886574522");
    assert.equal(sentCalls[1].anchor, undefined);
  });

  it("never suppresses manual /ai self-command drafts on owner manual reply or emoji reaction", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      autoReplyEnabled: false,
    });
    const store = new DraftStore(path.join(dir, "state.json"));
    const processing = store.upsertProcessing({
      chatId: "chat_grp_2",
      chatName: "研发群",
      chatType: "group",
      anchor: "",
      latestMsgId: "msg_quoted_1",
      replyMode: "quote",
      messages: [
        {
          msgId: "msg_quoted_1",
          senderId: "peer_2",
          senderName: "胡雅蓉",
          content: "帮我看下这个",
          timestamp: 1796890000,
          atMe: true,
        },
      ],
      agentId: "agent_cmd_1",
      isSelfCommand: true,
    });

    // Owner sending another manual message must NOT dismiss or cancel the /ai self-command draft
    const dismissed = store.dismissSupersededByOwnerReplyDetailed("chat_grp_2", "", "");
    assert.equal(dismissed.count, 0);
    assert.deepEqual(dismissed.cancelledProcessingAgentIds, []);
    assert.equal(store.list().find((d) => d.id === processing.id)?.status, "processing");

    // And lark_upsert_draft must bypass owner reaction & manual reply guards for /ai self-commands
    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      dispatchToChat: async () => ({ ok: true, agentId: "agent_cmd_1", output: "ok" }),
      onStatusChange: () => {},
    });
    let sentText = "";
    let reactionPullCalled = false;
    const tools = createLarkAgentTools({
      server: { notifications: { send: async () => {} } } as unknown as Parameters<typeof createLarkAgentTools>[0]["server"],
      getSettings: () => settings,
      store,
      bridge,
      sendReply: async (_paths, _region, req) => {
        sentText = req.text;
        return { ok: true, output: "ok", msgId: "sent_cmd_1" };
      },
      pullSelfReactions: async () => {
        reactionPullCalled = true;
        return {
          ok: true,
          byMessageId: {
            msg_quoted_1: [{ messageId: "msg_quoted_1", reactionType: "OK" }],
          },
        };
      },
    });

    const upsert = tools.find((t) => t.name === "lark_upsert_draft");
    assert.ok(upsert);
    const res = await upsert.execute(
      {
        chatId: "chat_grp_2",
        anchor: "",
        latestMsgId: "msg_quoted_1",
        draftText: "查好了 是泳道版本旧了",
        reasoning: "self command test",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
      },
      { agent: { id: "agent_cmd_1" } } as unknown as Parameters<typeof upsert.execute>[1],
    );

    assert.equal(reactionPullCalled, false);
    assert.match(sentText, /查好了/);
    assert.match(sentText, /AI代答/);
    assert.equal((res.structuredContent as { status?: string })?.status, "auto_sent");
  });

  it("does not treat a new /ai processing draft as cancelled when an older draft for the same msgId was ignored", () => {
    const dir = createTempDir();
    const store = new DraftStore(path.join(dir, "state.json"));

    // 1. Original incoming message creates draft #1, later auto-ignored when owner types /ai
    const oldDraft = store.upsertProcessing({
      chatId: "chat_dm_hu",
      chatName: "胡雅蓉",
      chatType: "p2p",
      anchor: "",
      latestMsgId: "msg_7717936958932323524",
      replyMode: "quote",
      messages: [
        {
          msgId: "msg_7717936958932323524",
          senderId: "u_hu",
          senderName: "胡雅蓉",
          content: "充值回来了，那个充值弹窗不会自动关闭",
          timestamp: 1796972249,
          atMe: false,
        },
      ],
      agentId: "agent_1",
    });
    store.markIgnored(oldDraft.id, "检测到你已在飞书手动回复，已自动忽略旧草稿");
    assert.equal(store.wasCancelledForBatch("chat_dm_hu", "", "msg_7717936958932323524"), true);

    // 2. Owner's /ai command creates a brand-new processing draft #2 referencing the same quoted msgId
    const newCmdDraft = store.upsertProcessing({
      chatId: "chat_dm_hu",
      chatName: "胡雅蓉",
      chatType: "p2p",
      anchor: "",
      latestMsgId: "msg_7717936958932323524",
      replyMode: "quote",
      messages: [
        {
          msgId: "msg_7717936958932323524",
          senderId: "u_hu",
          senderName: "胡雅蓉",
          content: "充值回来了，那个充值弹窗不会自动关闭",
          timestamp: 1796972249,
          atMe: false,
        },
        {
          msgId: "msg_7717937148225178902",
          senderId: "u_owner",
          senderName: "张明",
          content: "/ai 看下这个问题",
          timestamp: 1796972273,
          atMe: false,
        },
      ],
      agentId: "agent_1",
      isSelfCommand: true,
    });
    assert.equal(newCmdDraft.status, "processing");
    // Latest draft for this batch is now processing -> must NOT be reported as cancelled!
    assert.equal(store.wasCancelledForBatch("chat_dm_hu", "", "msg_7717936958932323524"), false);

    // 3. If owner explicitly cancels the new /ai draft, then it IS cancelled
    store.markIgnored(newCmdDraft.id, "主人在收件箱手动取消");
    assert.equal(store.wasCancelledForBatch("chat_dm_hu", "", "msg_7717936958932323524"), true);
  });
});
