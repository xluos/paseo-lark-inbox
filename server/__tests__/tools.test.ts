import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { larkInboxSettings } from "../../shared/contracts";
import type { LarkMessageBridge } from "../bridge";
import { resolvePaths } from "../paths";
import { writeCleanTranscriptFile, type ArchivedChatSession } from "../session-history";
import { DraftStore } from "../store";
import {
  buildAssistantSystemPrompt,
  createLarkAgentTools,
  ExternalTurnGuard,
  GENERAL_LARK_TOOL_NAMES,
  LARK_ASSISTANT_SYSTEM_PROMPT,
  SAFE_LARK_TOOL_NAMES,
} from "../tools";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("LARK_ASSISTANT_SYSTEM_PROMPT & SAFE_LARK_TOOL_NAMES", () => {
  it("registers lark_read_session_history in SAFE_LARK_TOOL_NAMES", () => {
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_read_session_history"), true);
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_read_messages"), true);
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_download_message_image"), true);
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_search_chats"), true);
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_list_pending_drafts"), true);
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_upsert_draft"), true);
    assert.equal(GENERAL_LARK_TOOL_NAMES.has("lark_download_message_image"), true);
  });

  it("keeps default system prompt generic and merges customSystemPrompt when configured", () => {
    assert.equal(LARK_ASSISTANT_SYSTEM_PROMPT.includes("/home/alice/"), false);
    assert.equal(LARK_ASSISTANT_SYSTEM_PROMPT.includes("dev-memory-cli"), false);
    assert.ok(LARK_ASSISTANT_SYSTEM_PROMPT.includes("lark_read_session_history"));
    assert.ok(LARK_ASSISTANT_SYSTEM_PROMPT.includes('"reply"'));
    assert.ok(LARK_ASSISTANT_SYSTEM_PROMPT.includes('"ignore"'));
    assert.ok(LARK_ASSISTANT_SYSTEM_PROMPT.includes("排期"));
    assert.ok(LARK_ASSISTANT_SYSTEM_PROMPT.includes("审批"));

    const basePrompt = buildAssistantSystemPrompt(larkInboxSettings.schema.parse({}));
    assert.equal(basePrompt.includes("主人自定义附加系统提示词"), false);

    const mergedPrompt = buildAssistantSystemPrompt(
      larkInboxSettings.schema.parse({
        customSystemPrompt: "排查进展时优先运行只读白板命令 dev-memory-cli board show",
      }),
    );
    assert.ok(mergedPrompt.includes("主人自定义附加系统提示词"));
    assert.ok(mergedPrompt.includes("dev-memory-cli board show"));
  });
});

describe("lark_read_session_history tool", () => {
  function setupTools(archivedByChat: Map<string, ArchivedChatSession[]>, larkxHome: string) {
    const settings = larkInboxSettings.schema.parse({ larkxHome });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const mockServer = {
      notifications: { async send() {} },
    } as unknown as PluginServerContext;
    const mockBridge = {
      getRecentBatch: () => null,
    } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      chatRouter: {
        listArchivedSessions: (chatId: string) => [...(archivedByChat.get(chatId) ?? [])],
        getArchivedSession: (chatId: string, agentId: string) =>
          (archivedByChat.get(chatId) ?? []).find((s) => s.agentId === agentId) ?? null,
      },
    });

    const historyTool = tools.find((t) => t.name === "lark_read_session_history");
    assert.ok(historyTool, "lark_read_session_history tool must be registered");
    return { historyTool, paths };
  }

  it("supports list, keyword search, paginated read, and strict per-chat isolation", async () => {
    const larkxHome = makeTempDir("lark-tools-home-");
    const settings = larkInboxSettings.schema.parse({ larkxHome });
    const paths = resolvePaths(settings);

    const file1 = writeCleanTranscriptFile(
      paths.chatSessionsDir,
      {
        chatId: "oc_chat_a",
        chatName: "联调群",
        agentId: "agent-older",
        title: "飞书 · 联调群",
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_600_000,
        reason: "idle_timeout",
      },
      [
        { role: "user", timestamp: "2026-12-04T01:00:00Z", text: "WebConsole 的微前端端口是多少？" },
        { role: "assistant", timestamp: "2026-12-04T01:00:10Z", text: "端口是 18743，通过 emo start ip_community 启动。" },
        { role: "user", timestamp: "2026-12-04T01:05:00Z", text: "好的，那 ip_wiki RPC 端口呢？" },
        { role: "assistant", timestamp: "2026-12-04T01:05:10Z", text: "ip_wiki RPC 监听 8888 端口。" },
      ],
    );

    const file2 = writeCleanTranscriptFile(
      paths.chatSessionsDir,
      {
        chatId: "oc_chat_a",
        chatName: "联调群",
        agentId: "agent-newer",
        title: "飞书 · 联调群",
        startedAt: 1_700_003_600_000,
        endedAt: 1_700_004_200_000,
        reason: "idle_timeout",
      },
      [
        { role: "user", timestamp: "2026-12-04T02:00:00Z", text: "今天的 PPE 泳道状态正常吗？" },
        { role: "assistant", timestamp: "2026-12-04T02:00:15Z", text: "已确认 PPE 泳道健康，无报错。" },
      ],
    );

    const archivedMap = new Map<string, ArchivedChatSession[]>([
      [
        "oc_chat_a",
        [
          {
            chatId: "oc_chat_a",
            chatName: "联调群",
            agentId: "agent-newer",
            title: "飞书 · 联调群",
            summary: "话题: 今天的 PPE 泳道状态正常吗？ | 结论: 已确认 PPE 泳道健康",
            startedAt: 1_700_003_600_000,
            endedAt: 1_700_004_200_000,
            turnCount: 2,
            transcriptPath: file2,
            reason: "idle_timeout",
          },
          {
            chatId: "oc_chat_a",
            chatName: "联调群",
            agentId: "agent-older",
            title: "飞书 · 联调群",
            summary: "话题: WebConsole 的微前端端口是多少？ | 结论: 8888",
            startedAt: 1_700_000_000_000,
            endedAt: 1_700_000_600_000,
            turnCount: 4,
            transcriptPath: file1,
            reason: "idle_timeout",
          },
        ],
      ],
    ]);

    const { historyTool } = setupTools(archivedMap, larkxHome);
    const execCtx = { agent: { id: "agent-live" } } as unknown as Parameters<typeof historyTool.execute>[1];

    // 1. list
    const listRes = await historyTool.execute(
      { chatId: "oc_chat_a", mode: "list", offset: 0, limit: 10 },
      execCtx,
    );
    assert.ok((listRes.text ?? "").includes("agent-newer"));
    assert.ok((listRes.text ?? "").includes("agent-older"));

    // 2. search (case-insensitive)
    const searchRes = await historyTool.execute(
      { chatId: "oc_chat_a", mode: "search", query: "webconsole", offset: 0, limit: 5 },
      execCtx,
    );
    assert.ok((searchRes.text ?? "").includes("agent-older"));
    assert.ok((searchRes.text ?? "").includes("18743") || (searchRes.text ?? "").includes("微前端端口"));
    const searchData = searchRes.structuredContent as { count: number; matches: Array<{ agentId: string }> };
    assert.equal(searchData.count, 1);
    assert.equal(searchData.matches[0].agentId, "agent-older");

    // 3. search empty query
    const emptySearchRes = await historyTool.execute(
      { chatId: "oc_chat_a", mode: "search", query: "   ", offset: 0, limit: 5 },
      execCtx,
    );
    assert.ok((emptySearchRes.text ?? "").includes("非空"));

    // 4. read paginated from specific agent
    const readPage1 = await historyTool.execute(
      { chatId: "oc_chat_a", mode: "read", agentId: "agent-older", offset: 0, limit: 2 },
      execCtx,
    );
    const page1Data = readPage1.structuredContent as {
      totalTurns: number;
      hasMore: boolean;
      turns: Array<{ turnIndex: number; text: string }>;
    };
    assert.equal(page1Data.totalTurns, 4);
    assert.equal(page1Data.hasMore, true);
    assert.equal(page1Data.turns.length, 2);
    assert.ok(page1Data.turns[1].text.includes("18743"));

    const readPage2 = await historyTool.execute(
      { chatId: "oc_chat_a", mode: "read", agentId: "agent-older", offset: 2, limit: 2 },
      execCtx,
    );
    const page2Data = readPage2.structuredContent as {
      hasMore: boolean;
      turns: Array<{ turnIndex: number; text: string }>;
    };
    assert.equal(page2Data.hasMore, false);
    assert.equal(page2Data.turns[1].turnIndex, 3);
    assert.ok(page2Data.turns[1].text.includes("8888"));

    // 5. read defaults to most recent archive when agentId omitted
    const readDefault = await historyTool.execute(
      { chatId: "oc_chat_a", mode: "read", offset: 0, limit: 10 },
      execCtx,
    );
    assert.ok((readDefault.text ?? "").includes("agent-newer"));
    assert.ok((readDefault.text ?? "").includes("PPE 泳道健康"));

    // 6. isolation: other chat cannot read oc_chat_a's history
    const otherChat = await historyTool.execute(
      { chatId: "oc_chat_b", mode: "read", agentId: "agent-older", offset: 0, limit: 10 },
      execCtx,
    );
    assert.ok((otherChat.text ?? "").includes("暂无已归档"));
  });

  it("auto-ignores drafts when AI suggests ignore without notifying or leaving them pending", async () => {
    const larkxHome = makeTempDir("lark-tools-ignore-");
    const settings = larkInboxSettings.schema.parse({ larkxHome });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    let notificationsSent = 0;
    const mockServer = {
      notifications: {
        async send() {
          notificationsSent += 1;
        },
      },
    } as unknown as PluginServerContext;
    const mockBridge = {
      getRecentBatch: () => null,
    } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
    });
    const upsertTool = tools.find((t) => t.name === "lark_upsert_draft");
    assert.ok(upsertTool);

    const execCtx = { agent: { id: "agent-1" } } as unknown as Parameters<typeof upsertTool.execute>[1];
    const res = await upsertTool.execute(
      {
        chatId: "g_test",
        chatName: "测试群",
        chatType: "group",
        anchor: "",
        draftText: "",
        reasoning: "对方只是回复「好的谢谢」，无需继续回复",
        suggestedAction: "ignore",
        decision: "ignore",
        confidence: "high",
      },
      execCtx,
    );

    const data = res.structuredContent as { status: string; draftId: string };
    assert.equal(data.status, "auto_ignored");
    assert.equal(notificationsSent, 0);
    assert.equal(store.pendingCount(), 0);
    const saved = store.getById(data.draftId);
    assert.equal(saved?.status, "ignored");
    assert.ok((saved?.sentResult ?? "").includes("AI 自动忽略"));
  });

  it("discards low-confidence drafts immediately without keeping pending state or notifying", async () => {
    const larkxHome = makeTempDir("lark-tools-low-conf-");
    const settings = larkInboxSettings.schema.parse({ larkxHome });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    let notificationsSent = 0;
    const mockServer = {
      notifications: {
        async send() {
          notificationsSent += 1;
        },
      },
    } as unknown as PluginServerContext;
    const mockBridge = {
      getRecentBatch: () => null,
    } as unknown as LarkMessageBridge;

    // Seed an active processing draft first to verify it is completely removed
    store.upsertProcessing({
      chatId: "g_low",
      chatName: "前端研发群",
      chatType: "group",
      anchor: "",
      latestMsgId: "m_low_1",
      replyMode: "quote",
      messages: [
        {
          msgId: "m_low_1",
          senderId: "u1",
          senderName: "同事",
          content: "这个排期怎么定？",
          timestamp: 1000,
          atMe: true,
        },
      ],
    });
    assert.equal(store.list().length, 1);

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
    });
    const upsertTool = tools.find((t) => t.name === "lark_upsert_draft");
    assert.ok(upsertTool);

    const execCtx = { agent: { id: "agent-1" } } as unknown as Parameters<typeof upsertTool.execute>[1];
    const res = await upsertTool.execute(
      {
        chatId: "g_low",
        chatName: "前端研发群",
        chatType: "group",
        anchor: "",
        latestMsgId: "m_low_1",
        draftText: "",
        reasoning: "信息不足，无法确定排期",
        suggestedAction: "reply",
        decision: "need_human",
        confidence: "low",
      },
      execCtx,
    );

    const data = res.structuredContent as { status: string; draftId: string; confidence: string };
    assert.equal(data.status, "discarded_low_confidence");
    assert.equal(data.confidence, "low");
    assert.equal(notificationsSent, 0);
    assert.equal(store.pendingCount(), 0);
    assert.equal(store.list().length, 0);
    assert.equal(store.getById(data.draftId), null);
  });

  it("sends owner self-command (/ai) replies directly without confirmation even when auto-reply is off", async () => {
    const larkxHome = makeTempDir("lark-tools-self-cmd-");
    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      dmMode: "off",
      groupMode: "off",
      autoReplyEnabled: false,
      autoReplySignature: "",
      outboundSendSignature: "",
    });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const sentPayloads: Array<{ chatId: string; text: string }> = [];
    const mockServer = {
      notifications: {
        async send() {},
      },
    } as unknown as PluginServerContext;
    const mockBridge = {
      getRecentBatch: () => ({
        groupKey: "g_any::",
        chatId: "g_any",
        chatName: "任意非白名单群",
        chatType: "group" as const,
        anchor: "",
        latestMsgId: "m_cmd_1",
        recommendedReplyMode: "direct" as const,
        messages: [
          {
            msgId: "m_cmd_1",
            senderId: "u_me",
            senderName: "我",
            content: "/ai 帮我回一下已经上了",
            timestamp: 1000,
            atMe: false,
          },
        ],
        dispatchedAt: Date.now(),
        isSelfCommand: true,
      }),
    } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      sendReply: async (_paths, _region, req) => {
        sentPayloads.push({ chatId: req.chatId, text: req.text });
        return { ok: true, output: "ok", msgId: "m_sent_1" };
      },
    });
    const upsertTool = tools.find((t) => t.name === "lark_upsert_draft");
    assert.ok(upsertTool);

    const execCtx = { agent: { id: "agent-1" } } as unknown as Parameters<typeof upsertTool.execute>[1];
    const res = await upsertTool.execute(
      {
        chatId: "g_any",
        chatName: "任意非白名单群",
        chatType: "group",
        anchor: "",
        latestMsgId: "m_cmd_1",
        draftText: "已经上了",
        reasoning: "主人 /ai 指令要求直接回复",
        suggestedAction: "reply",
        decision: "need_human",
        confidence: "medium",
      },
      execCtx,
    );

    const data = res.structuredContent as { status: string; draftId: string };
    assert.equal(data.status, "auto_sent");
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0]?.chatId, "g_any");
    assert.equal(sentPayloads[0]?.text, "已经上了");
    assert.equal(store.pendingCount(), 0);
    assert.equal(store.getById(data.draftId)?.status, "sent");
  });

  it("downloads message images via lark_download_message_image and returns local paths", async () => {
    const larkxHome = makeTempDir("lark-tools-download-img-");
    const settings = larkInboxSettings.schema.parse({ larkxHome });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const mockServer = {
      notifications: { async send() {} },
    } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const calls: Array<{ msgId: string; chatId?: string }> = [];
    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      downloadMessageImages: async (_paths, _region, input) => {
        calls.push({ msgId: input.msgId, chatId: input.chatId });
        return {
          ok: true,
          msgId: input.msgId,
          chatId: input.chatId ?? "1000000000000000003",
          msgType: 2,
          images: [
            {
              index: 0,
              key: "img_v3_test_key",
              path: "/tmp/paseo_media_cache/7716894326768340273_0.jpg",
              contentType: "image/jpeg",
              bytes: 234071,
            },
          ],
          output: "{}",
        };
      },
    });

    const downloadTool = tools.find((t) => t.name === "lark_download_message_image");
    assert.ok(downloadTool, "lark_download_message_image tool must be registered");
    const execCtx = { agent: { id: "agent-1" } } as unknown as Parameters<typeof downloadTool.execute>[1];
    const res = await downloadTool.execute(
      { msgId: "7716894326768340273", chatId: "1000000000000000003" },
      execCtx,
    );
    assert.deepEqual(calls, [{ msgId: "7716894326768340273", chatId: "1000000000000000003" }]);
    assert.ok((res.text ?? "").includes("/tmp/paseo_media_cache/7716894326768340273_0.jpg"));
    const data = res.structuredContent as { ok: boolean; images: Array<{ path: string; bytes: number }> };
    assert.equal(data.ok, true);
    assert.equal(data.images.length, 1);
    assert.equal(data.images[0]?.bytes, 234071);
  });

  it("supports AI react_only auto-reaction and pending recommendation via lark_upsert_draft without adding extra tools", async () => {
    const larkxHome = makeTempDir("lark-tools-react-only-");
    const autoSettings = larkInboxSettings.schema.parse({
      larkxHome,
      dmMode: "all_auto",
      groupMode: "all_auto",
      autoReplyEnabled: true,
      autoReplyMode: "smart",
      autoReplyMinConfidence: "high",
    });
    const paths = resolvePaths(autoSettings);
    const store = new DraftStore(paths.statePath);
    const reactions: Array<{ msgId: string; reactionType: string }> = [];
    const mockServer = {
      notifications: { async send() {} },
    } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => autoSettings,
      store,
      bridge: mockBridge,
      addReaction: async (_paths, _region, msgId, reactionType = "OK") => {
        reactions.push({ msgId, reactionType });
        return { ok: true, output: "OK" };
      },
    });

    const upsertTool = tools.find((t) => t.name === "lark_upsert_draft")!;
    const execCtx = { agent: { id: "agent-react" } } as unknown as Parameters<typeof upsertTool.execute>[1];

    // 1. Auto-react when auto-reply allows high-confidence react_only
    const res1 = await upsertTool.execute(
      {
        chatId: "g_react",
        chatName: "研发群",
        chatType: "group",
        anchor: "",
        latestMsgId: "m_done_1",
        draftText: "",
        reasoning: "对方同步已合码，贴个赞最自然",
        suggestedAction: "react",
        reactionType: "THUMBSUP",
        decision: "react_only",
        confidence: "high",
      },
      execCtx,
    );
    const data1 = res1.structuredContent as { status: string; reactionType: string; draftId: string };
    assert.equal(data1.status, "auto_reacted");
    assert.equal(data1.reactionType, "THUMBSUP");
    assert.deepEqual(reactions, [{ msgId: "m_done_1", reactionType: "THUMBSUP" }]);
    assert.equal(store.getById(data1.draftId)?.status, "sent");

    // 2. When auto-reply is off, keeps pending draft with reactionType recommendation for Inbox quick button
    const confirmSettings = larkInboxSettings.schema.parse({
      larkxHome,
      dmMode: "all_confirm",
      groupMode: "all_confirm",
      autoReplyEnabled: false,
    });
    const confirmTools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => confirmSettings,
      store,
      bridge: mockBridge,
      addReaction: async (_paths, _region, msgId, reactionType = "OK") => {
        reactions.push({ msgId, reactionType });
        return { ok: true, output: "OK" };
      },
    });
    const confirmUpsert = confirmTools.find((t) => t.name === "lark_upsert_draft")!;
    const res2 = await confirmUpsert.execute(
      {
        chatId: "g_react_2",
        chatName: "测试群",
        chatType: "group",
        anchor: "",
        latestMsgId: "m_done_2",
        draftText: "",
        reasoning: "对方发来收到，建议贴 OK",
        suggestedAction: "react",
        decision: "react_only",
        confidence: "high",
      },
      execCtx,
    );
    const data2 = res2.structuredContent as { status: string; draftId: string };
    assert.equal(data2.status, "pending");
    const pendingDraft = store.getById(data2.draftId);
    assert.equal(pendingDraft?.suggestedAction, "react");
    assert.equal(pendingDraft?.reactionType, "OK");
    assert.equal(reactions.length, 1);
  });

  it("blocks lark_ask_chat during external incoming turns and allows it during owner foreground turns", async () => {
    const larkxHome = makeTempDir("lark-ext-guard-");
    const settings = larkInboxSettings.schema.parse({ larkxHome });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const guard = new ExternalTurnGuard(10_000);

    let sentCount = 0;
    const mockServer = {
      notifications: { send: async () => {} },
    } as unknown as PluginServerContext;
    const mockBridge = {
      recordOutgoingSend: () => {},
      getRecentBatch: () => null,
    } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      isExternalIncomingTurn: (agentId) => guard.isActive(agentId),
      sendReply: async () => {
        sentCount += 1;
        return { ok: true, msgId: `om_sent_${sentCount}`, output: "OK" };
      },
    });
    const askChat = tools.find((t) => t.name === "lark_ask_chat")!;
    const execCtx = {
      agent: { id: "fg-bound-agent", cwd: "/tmp", workspaceId: null },
    } as unknown as Parameters<typeof askChat.execute>[1];

    // 1. Assistant system prompt distinguishes external incoming turns vs direct owner instructions
    assert.match(LARK_ASSISTANT_SYSTEM_PROMPT, /<feishu_messages>/);
    assert.match(LARK_ASSISTANT_SYSTEM_PROMPT, /lark_ask_chat/);

    // 2. External incoming turn is active -> lark_ask_chat is blocked at runtime
    guard.mark("fg-bound-agent", 1000);
    assert.equal(guard.isActive("fg-bound-agent", 5000), true);
    assert.equal(guard.isActive("fg-bound-agent", 12_000), false); // TTL expired

    guard.mark("fg-bound-agent");
    const blockedRes = await askChat.execute(
      {
        chatId: "700123",
        text: "收到，我来跟进",
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "",
      },
      execCtx,
    );
    const blockedData = blockedRes.structuredContent as { status: string; reason: string };
    assert.equal(blockedData.status, "blocked");
    assert.equal(blockedData.reason, "external_incoming_turn");
    assert.equal(sentCount, 0);

    // 2b. lark_upsert_draft MUST still work during an external incoming turn (regression check)
    const upsertDraft = tools.find((t) => t.name === "lark_upsert_draft")!;
    const draftRes = await upsertDraft.execute(
      {
        chatId: "700123",
        chatName: "测试私聊",
        chatType: "p2p",
        anchor: "",
        latestMsgId: "m_ext_1",
        replyMode: "direct",
        draftText: "收到，我看下回复你",
        reasoning: "外部来信正常提交草稿",
        suggestedAction: "reply",
        decision: "need_human",
        confidence: "medium",
      },
      execCtx,
    );
    const draftData = draftRes.structuredContent as { status: string; draftId: string };
    assert.equal(draftData.status, "pending");
    assert.ok(draftData.draftId);
    assert.equal(sentCount, 0);

    // 3. After agent.turn.after clears the guard -> owner foreground instruction succeeds directly
    guard.clear("fg-bound-agent");
    const allowedRes = await askChat.execute(
      {
        chatId: "700123",
        text: "收到，我来跟进",
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "",
      },
      execCtx,
    );
    const allowedData = allowedRes.structuredContent as { status: string; msgId: string };
    assert.equal(allowedData.status, "sent");
    assert.equal(allowedData.msgId, "om_sent_1");
    assert.equal(sentCount, 1);
  });
});
