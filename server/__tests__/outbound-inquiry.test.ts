import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { larkInboxSettings } from "../../shared/contracts";
import { buildInquiryReplyPrompt, type LarkMessageBridge } from "../bridge";
import { DEFAULT_INQUIRY_TTL_MS, FOLLOW_UP_MS, OutboundInquiryStore } from "../inquiries";
import { parseSentMsgId } from "../lark-cli";
import { resolvePaths } from "../paths";
import type { RawLarkMessage } from "../sqlite-reader";
import { DraftStore, evaluateOutboundAutoSend } from "../store";
import {
  buildGeneralAgentLarkHint,
  createLarkAgentTools,
  GENERAL_AGENT_LARK_HINT,
  GENERAL_LARK_TOOL_NAMES,
  resolveChatsBoundToAgent,
  SAFE_LARK_TOOL_NAMES,
} from "../tools";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createChatsDb(larkxHome: string): string {
  const dbPath = path.join(larkxHome, "messages.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE chats (
      chat_id TEXT PRIMARY KEY,
      name TEXT,
      chat_type INTEGER,
      updated_at TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      msg_id TEXT,
      chat_id TEXT,
      chat_name TEXT,
      chat_type INTEGER,
      sender_id TEXT,
      sender_name TEXT,
      msg_type INTEGER,
      content TEXT,
      create_time INTEGER,
      direction TEXT
    );
  `);
  const insChat = db.prepare("INSERT INTO chats (chat_id, name, chat_type, updated_at) VALUES (?, ?, ?, ?)");
  insChat.run("g_allowed", "前端研发群", 2, "2026-12-04 16:00:00");
  insChat.run("g_other", "无关大群", 2, "2026-12-04 16:05:00");
  insChat.run("dm_wang", "汪睿麟", 1, "2026-12-04 16:10:00");
  insChat.run("dm_boss", "老板私聊", 1, "2026-12-04 16:11:00");
  db.close();
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("cross-session lark_ask_chat, allowlist search, and inquiry reply backflow", () => {
  it("merges legacy inquiries, keeps 48h quote/topic tracking after sliding 15m follow-up, and cools foreground visibility", () => {
    const file = path.join(makeTempDir("inquiry-merge-"), "inquiries.json");
    let now = 1_700_000_000_000;
    const open = () => new OutboundInquiryStore(file, { now: () => now });
    const input = {
      originAgentId: "agent",
      chatId: "dm",
      chatType: "p2p" as const,
      chatName: "Alice",
      questionText: "app_23305 readiness 和 Supabase 门禁帮看下",
      sentMsgId: "first",
    };
    const initial = open();
    const first = initial.register(input);
    assert.equal(first.expiresAt - first.createdAt, DEFAULT_INQUIRY_TTL_MS);
    assert.equal(DEFAULT_INQUIRY_TTL_MS, 48 * 60 * 60 * 1000);

    now += 1000;
    const second = initial.register({
      ...input,
      sentMsgId: "second",
      questionText: "app_23305 readiness 补发一个细节",
    });
    assert.deepEqual(initial.listActive(), [second]);

    // Legacy file with duplicate (originAgentId, chatId) entries merges into one and preserves previousQuotes
    writeFileSync(file, JSON.stringify({ inquiries: [first, { ...second, previousQuotes: [] }] }));
    const store = open();
    assert.equal(store.listActive().length, 1);

    // Another agent in same chat stays independent
    store.register({ ...input, originAgentId: "other", sentMsgId: "other" });
    const message = (extra: Partial<{ parentId: string; content: string }> = {}) => ({
      chatId: "dm",
      chatType: "p2p" as const,
      parentId: extra.parentId ?? "",
      rootId: "",
      anchor: "",
      createTime: now / 1000,
      atAll: false,
      atMeDirect: false,
      mentionsOthers: false,
      content: extra.content ?? "",
    });
    assert.equal(store.matchIncoming(message({ parentId: "first" }))?.id, second.id);
    assert.equal(store.removeByChat("dm", "other"), 1);

    // Overnight (11h later): unreplied inquiry is still foreground-active and matches quoted reply
    now += 11 * 60 * 60 * 1000;
    assert.equal(store.listActive().length, 1);
    assert.equal(store.matchIncoming(message({ parentId: "second", content: "我看下这两个" }))?.id, second.id);
    store.recordReply(second.id);

    // Sliding 15m follow-up window: 14m after 1st reply, short unquoted reply still matches and slides repliedAt
    const resumed = open();
    let notifications = 0;
    resumed.subscribe(() => {
      notifications += 1;
    });
    now += 14 * 60_000;
    assert.equal(resumed.listActive().length, 1);
    assert.equal(resumed.matchIncoming(message({ content: "马上查完了" }))?.replyCount, 1);
    resumed.recordReply(second.id);

    // 10m after 2nd reply (24m after 1st reply): still inside sliding 15m window
    now += 10 * 60_000;
    assert.equal(resumed.listActive().length, 1);
    assert.equal(resumed.matchIncoming(message({ content: "再补一条" }))?.replyCount, 2);

    // 16m after 2nd reply (> FOLLOW_UP_MS): cools into silent standby
    now += FOLLOW_UP_MS - 10 * 60_000 + 60_000;
    const beforeNotify = notifications;
    resumed.pruneAndNotifyIfChanged();
    assert.equal(notifications, beforeNotify + 1, "cooling into silent standby should notify subscribers");
    assert.equal(resumed.listActive().length, 0, "silent standby should not clutter UI banner / pre-router");
    assert.equal(resumed.listActive({ includeSilent: true }).length, 1);

    // Unrelated unquoted chatter in silent standby MUST NOT hijack
    assert.equal(resumed.matchIncoming(message({ content: "中午一起吃饭吗" })), null);

    // Explicit quote to current OR previous sentMsgId STILL matches in silent standby (even hours later)
    now += 2 * 60 * 60 * 1000;
    assert.equal(resumed.matchIncoming(message({ parentId: "first", content: "搞定了" }))?.id, second.id);
    assert.equal(resumed.matchIncoming(message({ parentId: "second", content: "刚修完" }))?.id, second.id);

    // On-topic unquoted P2P conclusion 2h after "我看下" STILL matches
    assert.equal(
      resumed.matchIncoming(message({ content: "app_23305 的 readiness 问题我改好了" }))?.id,
      second.id,
    );

    // Explicit removeByChat clears silent standby too so quotes stop matching
    assert.equal(resumed.removeByChat("dm", "agent"), 1);
    assert.equal(resumed.matchIncoming(message({ parentId: "second", content: "再补一句" })), null);

    // Re-registering after reply resets replyCount to 0 and replaces prior record
    const next = resumed.register(input);
    resumed.recordReply(next.id);
    const followUp = resumed.register({ ...input, sentMsgId: "follow-up" });
    resumed.recordReply(next.id); // stale id is a no-op
    assert.deepEqual(resumed.listActive(), [followUp]);
    assert.equal(followUp.replyCount, 0);

    // Beyond 48h TTL: fully expires and even quotes stop matching
    now += DEFAULT_INQUIRY_TTL_MS + 1000;
    assert.equal(resumed.matchIncoming(message({ parentId: "follow-up", content: "过两天再回" })), null);
    assert.equal(resumed.listActive({ includeSilent: true }).length, 0);
  });

  it("keeps group @me + topic matching alive for 60m even after an earlier acknowledgement reply", () => {
    const file = path.join(makeTempDir("inquiry-group-followup-"), "inquiries.json");
    let now = 1_700_000_000_000;
    const store = new OutboundInquiryStore(file, { now: () => now });
    const grp = store.register({
      originAgentId: "agent-grp",
      chatId: "g_dev",
      chatType: "group",
      chatName: "研发群",
      sentMsgId: "grp_msg_1",
      questionText: "@凯军 帮看下 app_23305 readiness 和 Supabase 门禁",
      targetNames: ["凯军"],
    });

    // 5m later: target replies "我看下"
    now += 5 * 60_000;
    store.recordReply(grp.id);

    // 35m after first reply (> 15m FOLLOW_UP_MS, < 60m GROUP_TOPIC_MATCH_WINDOW_MS):
    // Hidden from foreground listActive(), but @me + on-topic reply STILL matches!
    now += 35 * 60_000;
    assert.equal(store.listActive().length, 0);
    assert.equal(
      store.matchIncoming({
        chatId: "g_dev",
        chatType: "group",
        parentId: "",
        rootId: "",
        anchor: "",
        createTime: now / 1000,
        atAll: false,
        atMeDirect: true,
        mentionsOthers: false,
        senderName: "袁凯军",
        content: "@我 app_23305 readiness 修完了",
      })?.id,
      grp.id,
    );

    // Unrelated @me after 15m does NOT match
    assert.equal(
      store.matchIncoming({
        chatId: "g_dev",
        chatType: "group",
        parentId: "",
        rootId: "",
        anchor: "",
        createTime: now / 1000,
        atAll: false,
        atMeDirect: true,
        mentionsOthers: false,
        senderName: "袁凯军",
        content: "@我 明天吃啥",
      }),
      null,
    );

    // 20h later (> 60m): unquoted @me no longer matches, but explicit quote still matches within 48h
    now += 20 * 60 * 60 * 1000;
    assert.equal(
      store.matchIncoming({
        chatId: "g_dev",
        chatType: "group",
        parentId: "",
        rootId: "",
        anchor: "",
        createTime: now / 1000,
        atAll: false,
        atMeDirect: true,
        mentionsOthers: false,
        senderName: "袁凯军",
        content: "@我 app_23305 readiness 补发下",
      }),
      null,
    );
    assert.equal(
      store.matchIncoming({
        chatId: "g_dev",
        chatType: "group",
        parentId: "grp_msg_1",
        rootId: "grp_msg_1",
        anchor: "",
        createTime: now / 1000,
        atAll: false,
        atMeDirect: false,
        mentionsOthers: false,
        senderName: "袁凯军",
        content: "已合并上线",
      })?.id,
      grp.id,
    );
  });

  it("parses sent msg_id from lark send output and registers general tools", () => {
    assert.equal(parseSentMsgId("已发送 msg_id=7583999111"), "7583999111");
    assert.equal(parseSentMsgId("OK"), "");
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_ask_chat"), true);
    assert.equal(GENERAL_LARK_TOOL_NAMES.has("lark_ask_chat"), true);
    assert.equal(GENERAL_LARK_TOOL_NAMES.has("lark_search_chats"), true);
    assert.equal(GENERAL_LARK_TOOL_NAMES.has("lark_read_messages"), true);
  });

  it("evaluates outbound auto-send using decoupled DM/group whitelist policies", () => {
    const settings = larkInboxSettings.schema.parse({
      autoReplyEnabled: true,
      autoReplyDmPolicy: "all",
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "g_allowed",
      autoReplyExcludeChats: "dm_boss",
    });

    assert.equal(evaluateOutboundAutoSend(settings, "g_allowed", "group").allow, true);
    assert.equal(evaluateOutboundAutoSend(settings, "g_other", "group").allow, false);
    assert.equal(evaluateOutboundAutoSend(settings, "dm_wang", "p2p").allow, true);
    assert.equal(evaluateOutboundAutoSend(settings, "dm_boss", "p2p").allow, false);
  });

  it("restricts lark_search_chats groups to whitelist by default while keeping allowed DMs searchable", async () => {
    const larkxHome = makeTempDir("lark-allow-search-");
    createChatsDb(larkxHome);

    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      autoReplyEnabled: true,
      autoReplyDmPolicy: "all",
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "g_allowed",
      autoReplyExcludeChats: "dm_boss",
    });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const inquiryStore = new OutboundInquiryStore(paths.inquiriesPath);
    const mockServer = { notifications: { async send() {} } } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      inquiryStore,
    });
    const searchTool = tools.find((t) => t.name === "lark_search_chats")!;
    const execCtx = { agent: { id: "coding-agent-1" } } as unknown as Parameters<
      typeof searchTool.execute
    >[1];

    const res = await searchTool.execute(
      { query: "", online: false, includeNonWhitelisted: false },
      execCtx,
    );
    const data = res.structuredContent as { chats: Array<{ chatId: string; autoReplyAllowed: boolean }> };
    const ids = data.chats.map((c) => c.chatId);
    assert.ok(ids.includes("g_allowed"), "whitelisted group must be returned");
    assert.ok(ids.includes("dm_wang"), "allowed DM must be returned");
    assert.equal(ids.includes("g_other"), false, "non-whitelisted group must NOT be returned by default");
    assert.equal(ids.includes("dm_boss"), false, "excluded DM must NOT be returned by default");

    // Empty miss on non-whitelisted group guides agent to use includeNonWhitelisted=true when owner explicitly named it
    const missRes = await searchTool.execute(
      { query: "无关大群", online: false, includeNonWhitelisted: false },
      execCtx,
    );
    assert.match(missRes.text ?? "", /includeNonWhitelisted=true/);

    // Whitespace-normalized matching works when searching non-whitelisted groups with includeNonWhitelisted=true
    const db = new DatabaseSync(path.join(larkxHome, "messages.db"));
    db.prepare("INSERT INTO chats (chat_id, name, chat_type, updated_at) VALUES (?, ?, ?, ?)").run(
      "g_double_space",
      "XAgent  方案和 Code Reveiw",
      2,
      "2026-12-24 15:00:00",
    );
    db.close();
    const hitRes = await searchTool.execute(
      { query: "XAgent 方案和 Code Reveiw", online: false, includeNonWhitelisted: true },
      execCtx,
    );
    const hitChats = (hitRes.structuredContent as { chats: Array<{ chatId: string }> }).chats;
    assert.equal(hitChats.some((c) => c.chatId === "g_double_space"), true);
    assert.match(GENERAL_AGENT_LARK_HINT, /includeNonWhitelisted:\s*true/);
  });

  it("sends lark_ask_chat directly with signature and reply tracking even for non-whitelisted chat", async () => {
    const larkxHome = makeTempDir("lark-ask-direct-");
    createChatsDb(larkxHome);

    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      autoReplyEnabled: true,
      autoReplyDmPolicy: "all",
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "g_allowed",
      autoReplySignature: "——— AI代答",
      outboundSendSignature: "——— AI代发",
    });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const inquiryStore = new OutboundInquiryStore(paths.inquiriesPath);
    let notifTitle = "";
    const sentCalls: Array<{ chatId: string; text: string; aiWatermark?: boolean }> = [];
    const mockServer = {
      notifications: {
        async send(input: { title: string }) {
          notifTitle = input.title;
        },
      },
    } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      inquiryStore,
      sendReply: async (_paths, _region, req) => {
        sentCalls.push({ chatId: req.chatId, text: req.text, aiWatermark: req.aiWatermark });
        return { ok: true, output: "ok", msgId: "msg_direct_1" };
      },
    });
    const askTool = tools.find((t) => t.name === "lark_ask_chat")!;
    const execCtx = { agent: { id: "origin-session-42" } } as unknown as Parameters<
      typeof askTool.execute
    >[1];

    const res = await askTool.execute(
      {
        chatId: "g_other",
        text: "这个接口啥时候能联调呀",
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "确认联调时间",
      },
      execCtx,
    );
    const data = res.structuredContent as { status: string; draftId: string; inquiryId: string | null };
    assert.equal(data.status, "sent");
    assert.ok(notifTitle.includes("已代发飞书消息"));
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0]?.chatId, "g_other");
    assert.equal(sentCalls[0]?.text, "这个接口啥时候能联调呀\n\n——— AI代发");
    assert.equal(sentCalls[0]?.aiWatermark, true);
    assert.ok(data.inquiryId);
    const draft = store.getById(data.draftId);
    assert.equal(draft?.status, "sent");
    assert.equal(draft?.originAgentId, "origin-session-42");
    assert.equal(draft?.isOutboundInquiry, true);
  });

  it("matches replies back to the originating session in OutboundInquiryStore", () => {
    const dir = makeTempDir("lark-inq-match-");
    let nowMs = 1_700_000_000_000;
    const inquiryStore = new OutboundInquiryStore(path.join(dir, "inquiries.json"), {
      now: () => nowMs,
    });

    const inq = inquiryStore.register({
      originAgentId: "coding-session-A",
      chatId: "g_allowed",
      chatName: "前端研发群",
      chatType: "group",
      sentMsgId: "msg_sent_999",
      questionText: "账单接口上线了吗",
    });

    // 1. Direct quote reply to msg_sent_999 -> matches!
    const mQuote = inquiryStore.matchIncoming({
      chatId: "g_allowed",
      chatType: "group",
      anchor: "",
      rootId: "",
      parentId: "msg_sent_999",
      createTime: Math.floor((nowMs + 30_000) / 1000),
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    });
    assert.equal(mQuote?.id, inq.id);
    assert.equal(mQuote?.originAgentId, "coding-session-A");

    // 2. Follow-up within 15m without @others -> matches!
    const mFollowUp = inquiryStore.matchIncoming(
      {
        chatId: "g_allowed",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 60_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
      },
      { isGroupFollowUp: true },
    );
    assert.equal(mFollowUp?.id, inq.id);

    // 3. Message explicitly @-mentioning someone else -> does NOT match!
    const mOther = inquiryStore.matchIncoming(
      {
        chatId: "g_allowed",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 60_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: true,
      },
      { isGroupFollowUp: true },
    );
    assert.equal(mOther, null);

    // 4. Prompt builder includes original inquiry & reply content
    const replyMsg: RawLarkMessage = {
      id: 10,
      msgId: "m_reply",
      chatId: "g_allowed",
      chatName: "前端研发群",
      chatTypeNum: 2,
      chatType: "group",
      scope: "chat",
      anchor: "",
      rootId: "",
      parentId: "msg_sent_999",
      senderId: "u_zhan",
      senderName: "李华",
      msgType: 4,
      msgTypeName: "TEXT",
      content: "明天下午上",
      contentData: "{}",
      position: 10,
      createTime: Math.floor((nowMs + 30_000) / 1000),
      direction: "in",
      atMe: false,
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    };
    const prompt = buildInquiryReplyPrompt(inq, [replyMsg]);
    assert.ok(prompt.includes("账单接口上线了吗"));
    assert.ok(prompt.includes("明天下午上"));
    assert.ok(prompt.includes("lark_ask_chat"));
  });

  it("resolves workspace-bound chats for general prompt hint and prioritizes them in lark_search_chats", async () => {
    const larkxHome = makeTempDir("lark-bound-hint-");
    createChatsDb(larkxHome);

    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      autoReplyEnabled: true,
      autoReplyDmPolicy: "all",
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "g_allowed",
      chatWorkspaces: {
        g_other: {
          workspaceId: "ws-project-b",
          cwd: "/repo/project-b/",
          label: "Project B",
        },
        g_allowed: {
          workspaceId: "ws-project-a",
          cwd: "/repo/project-a",
          label: "Project A",
        },
      },
    });

    // 1. Prompt hint for workspace B includes g_other even though it is not in whitelist
    const boundForB = resolveChatsBoundToAgent(
      settings,
      { agentId: "agent-b-1", workspaceId: "ws-project-b", cwd: "/repo/project-b" },
      (cid) => (cid === "g_other" ? { chatName: "无关大群", chatType: "group" } : null),
    );
    assert.equal(boundForB.length, 1);
    assert.equal(boundForB[0]?.chatId, "g_other");
    assert.equal(boundForB[0]?.matchReason, "workspace");

    const hintB = buildGeneralAgentLarkHint(boundForB);
    assert.ok(hintB.includes("当前工作区已绑定的飞书会话"));
    assert.ok(hintB.includes("无关大群"));
    assert.ok(hintB.includes("chat_id=g_other"));

    // 2. Unbound workspace gets plain GENERAL_AGENT_LARK_HINT
    const boundForC = resolveChatsBoundToAgent(settings, {
      agentId: "agent-c-1",
      workspaceId: "ws-project-c",
      cwd: "/repo/project-c",
    });
    assert.equal(boundForC.length, 0);
    assert.equal(buildGeneralAgentLarkHint(boundForC), GENERAL_AGENT_LARK_HINT);

    // 3. lark_search_chats surfaces and pins workspace-bound chat first with badge
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const inquiryStore = new OutboundInquiryStore(paths.inquiriesPath);
    const mockServer = { notifications: { async send() {} } } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      inquiryStore,
    });
    const searchTool = tools.find((t) => t.name === "lark_search_chats")!;
    const execCtx = {
      agent: { id: "agent-b-1", workspaceId: "ws-project-b", cwd: "/repo/project-b" },
    } as unknown as Parameters<typeof searchTool.execute>[1];

    const res = await searchTool.execute(
      { query: "", online: false, includeNonWhitelisted: false },
      execCtx,
    );
    const data = res.structuredContent as {
      chats: Array<{ chatId: string; boundToCurrentWorkspace: boolean }>;
    };
    assert.equal(data.chats[0]?.chatId, "g_other");
    assert.equal(data.chats[0]?.boundToCurrentWorkspace, true);
    assert.ok((res.text ?? "").includes("[当前工作区绑定]"));
  });

  it("enforces strict quote/thread reply matching when a different workspace sends lark_ask_chat into a bound group", async () => {
    const larkxHome = makeTempDir("lark-cross-ws-strict-");
    createChatsDb(larkxHome);

    let nowMs = 1_700_000_000_000;
    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      autoReplyEnabled: true,
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "g_allowed",
      chatWorkspaces: {
        g_allowed: {
          workspaceId: "ws-alpha",
          cwd: "/repo/alpha",
          label: "Alpha",
        },
      },
    });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const inquiryStore = new OutboundInquiryStore(paths.inquiriesPath, { now: () => nowMs });
    const mockServer = { notifications: { async send() {} } } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    let msgSeq = 0;
    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      inquiryStore,
      sendReply: async () => {
        msgSeq += 1;
        return { ok: true, output: "ok", msgId: `msg_sent_${msgSeq}` };
      },
    });
    const askTool = tools.find((t) => t.name === "lark_ask_chat")!;

    // Workspace B sends an inquiry into g_allowed (which is bound to Workspace A)
    const crossWsCtx = {
      agent: { id: "agent-beta", workspaceId: "ws-beta", cwd: "/repo/beta" },
    } as unknown as Parameters<typeof askTool.execute>[1];

    const resB = await askTool.execute(
      {
        chatId: "g_allowed",
        text: "帮忙看下这个公共包版本",
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "跨工作区询问",
      },
      crossWsCtx,
    );
    const dataB = resB.structuredContent as { status: string; replyMatchMode: string };
    assert.equal(dataB.status, "sent");
    assert.equal(dataB.replyMatchMode, "strict");
    assert.ok((resB.text ?? "").includes("精准回复追踪"));

    // Unquoted @me in g_allowed must NOT be hijacked by Workspace B -> returns null so it routes to Workspace A
    const unquotedAtMe = inquiryStore.matchIncoming(
      {
        chatId: "g_allowed",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 60_000) / 1000),
        atMeDirect: true,
        atAll: false,
        mentionsOthers: false,
      },
      { isGroupFollowUp: true },
    );
    assert.equal(unquotedAtMe, null);

    // Direct quote reply to Workspace B's sent message MUST still route back to Workspace B
    const quotedReplyToB = inquiryStore.matchIncoming({
      chatId: "g_allowed",
      chatType: "group",
      anchor: "",
      rootId: "",
      parentId: "msg_sent_1",
      createTime: Math.floor((nowMs + 120_000) / 1000),
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    });
    assert.equal(quotedReplyToB?.originAgentId, "agent-beta");

    // Workspace A (the bound workspace itself) sending lark_ask_chat stays in normal mode
    nowMs += 180_000;
    const sameWsCtx = {
      agent: { id: "agent-alpha", workspaceId: "ws-alpha", cwd: "/repo/alpha" },
    } as unknown as Parameters<typeof askTool.execute>[1];
    const resA = await askTool.execute(
      {
        chatId: "g_allowed",
        text: "alpha 这边发版好了吗",
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "本工作区询问",
      },
      sameWsCtx,
    );
    const dataA = resA.structuredContent as { status: string; replyMatchMode: string };
    assert.equal(dataA.status, "sent");
    assert.equal(dataA.replyMatchMode, "normal");

    // Unquoted @me now matches Workspace A's normal inquiry while quote to msg_sent_1 still matches B
    const unquotedAfterA = inquiryStore.matchIncoming({
      chatId: "g_allowed",
      chatType: "group",
      anchor: "",
      rootId: "",
      parentId: "",
      createTime: Math.floor((nowMs + 30_000) / 1000),
      atMeDirect: true,
      atAll: false,
      mentionsOthers: false,
    });
    assert.equal(unquotedAfterA?.originAgentId, "agent-alpha");

    const stillQuotedToB = inquiryStore.matchIncoming({
      chatId: "g_allowed",
      chatType: "group",
      anchor: "",
      rootId: "",
      parentId: "msg_sent_1",
      createTime: Math.floor((nowMs + 40_000) / 1000),
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    });
    assert.equal(stillQuotedToB?.originAgentId, "agent-beta");
  });

  it("shares project-level chat binding across any existing or newly created workspace/worktree in the same project", async () => {
    const larkxHome = makeTempDir("lark-project-binding-");
    createChatsDb(larkxHome);

    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      autoReplyEnabled: true,
      autoReplyGroupPolicy: "allowlist",
      autoReplyChatIds: "g_allowed",
      chatWorkspaces: {
        g_other: {
          projectId: "prj_starlight",
          workspaceId: "",
          agentId: "",
          cwd: "/repo/starlight",
          label: "worldbook-starlight",
        },
      },
    });

    // Worktree under prj_starlight has a different cwd, but resolves to the same projectId
    const bound = resolveChatsBoundToAgent(
      settings,
      {
        agentId: "agent-wt-new",
        workspaceId: "ws-wt-new",
        projectId: "prj_starlight",
        cwd: "/tmp/paseo-worktrees/starlight-feat-1",
      },
      (cid) => (cid === "g_other" ? { chatName: "账单群", chatType: "group" } : null),
    );
    assert.equal(bound.length, 1);
    assert.equal(bound[0]?.chatId, "g_other");
    assert.equal(bound[0]?.matchReason, "project");

    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const inquiryStore = new OutboundInquiryStore(paths.inquiriesPath);
    const mockServer = { notifications: { async send() {} } } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      inquiryStore,
      resolveProjectId: async (wsId) => (wsId === "ws-wt-new" ? "prj_starlight" : "prj_other"),
      sendReply: async () => ({ ok: true, output: "ok", msgId: "msg_proj_1" }),
    });
    const searchTool = tools.find((t) => t.name === "lark_search_chats")!;
    const askTool = tools.find((t) => t.name === "lark_ask_chat")!;

    const wtCtx = {
      agent: {
        id: "agent-wt-new",
        workspaceId: "ws-wt-new",
        cwd: "/tmp/paseo-worktrees/starlight-feat-1",
      },
    } as unknown as Parameters<typeof searchTool.execute>[1];

    const searchRes = await searchTool.execute(
      { query: "", online: false, includeNonWhitelisted: false },
      wtCtx,
    );
    const searchData = searchRes.structuredContent as {
      chats: Array<{ chatId: string; boundToCurrentWorkspace: boolean }>;
    };
    assert.equal(searchData.chats[0]?.chatId, "g_other");
    assert.equal(searchData.chats[0]?.boundToCurrentWorkspace, true);

    // Sending from same project's worktree stays in normal reply tracking mode
    const askSameProj = await askTool.execute(
      {
        chatId: "g_other",
        text: "账单新分支提测了",
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "同步进度",
      },
      wtCtx,
    );
    assert.equal((askSameProj.structuredContent as { replyMatchMode: string }).replyMatchMode, "normal");

    // Sending from another project uses strict reply tracking mode
    const otherProjCtx = {
      agent: { id: "agent-other", workspaceId: "ws-other", cwd: "/repo/other" },
    } as unknown as Parameters<typeof askTool.execute>[1];
    const askOtherProj = await askTool.execute(
      {
        chatId: "g_other",
        text: "跨项目咨询一下",
        anchor: "",
        replyMode: "direct",
        trackReply: true,
        reason: "跨项目询问",
      },
      otherProjCtx,
    );
    assert.equal((askOtherProj.structuredContent as { replyMatchMode: string }).replyMatchMode, "strict");
  });

  it("accepts mentions with numeric userId, ou_ open_id, empty userId, or omitted userId in lark_ask_chat", async () => {
    const larkxHome = makeTempDir("lark-ask-mentions-");
    createChatsDb(larkxHome);

    const settings = larkInboxSettings.schema.parse({
      larkxHome,
      autoReplySignature: "",
    });
    const paths = resolvePaths(settings);
    const store = new DraftStore(paths.statePath);
    const inquiryStore = new OutboundInquiryStore(paths.inquiriesPath);
    const sentMentions: Array<Array<{ userId?: string; name: string }> | undefined> = [];
    const mockServer = {
      notifications: { async send() {} },
    } as unknown as PluginServerContext;
    const mockBridge = { getRecentBatch: () => null } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
      inquiryStore,
      sendReply: async (_paths, _region, req) => {
        sentMentions.push(req.mentions);
        return { ok: true, output: "ok", msgId: "msg_mentions_1" };
      },
    });
    const askTool = tools.find((t) => t.name === "lark_ask_chat")!;
    const parsedInput = askTool.input.parse({
      chatId: "g_other",
      text: "帮我看下测试环境",
      mentions: [
        { userId: "7000000000000000001", name: "张三" },
        { userId: "ou_1234567890abcdef", name: "王伟" },
        { userId: "", name: "林晓明" },
        { name: "汪睿麟" },
      ],
    });

    const execCtx = { agent: { id: "origin-session-mentions" } } as unknown as Parameters<
      typeof askTool.execute
    >[1];
    const res = await askTool.execute(parsedInput, execCtx);
    assert.equal((res.structuredContent as { status: string }).status, "sent");
    assert.deepEqual(sentMentions, [
      [
        { userId: "7000000000000000001", name: "张三" },
        { userId: "ou_1234567890abcdef", name: "王伟" },
        { userId: "", name: "林晓明" },
        { name: "汪睿麟" },
      ],
    ]);
    const active = inquiryStore.listActive();
    assert.equal(active.length, 1);
    assert.deepEqual(active[0]?.targetUserIds, ["7000000000000000001"]);
    assert.deepEqual(active[0]?.targetNames, ["张三", "王伟", "林晓明", "汪睿麟"]);
  });

  it("routes concurrent multi-session group replies by target person and topic without hijacking", () => {
    const dir = makeTempDir("lark-inq-multi-session-");
    let nowMs = 1_700_000_000_000;
    const inquiryStore = new OutboundInquiryStore(path.join(dir, "inquiries.json"), {
      now: () => nowMs,
    });

    // Session B asks 晓东 about a logid (colloquial leading name without @mention)
    const inqB = inquiryStore.register({
      originAgentId: "session-logid-B",
      chatId: "g_starlight",
      chatName: "项目联调群",
      chatType: "group",
      sentMsgId: "msg_b_1",
      questionText: "晓东看下 logid 2026120819181488 报错原因",
      topicText: "排查移动端明细接口报错",
    });

    // 1 minute later, Session A asks @王伟 about 移动端设计稿 & Schema (newer!)
    nowMs += 60_000;
    const inqA = inquiryStore.register({
      originAgentId: "session-mobile-A",
      chatId: "g_starlight",
      chatName: "项目联调群",
      chatType: "group",
      sentMsgId: "msg_a_1",
      questionText: "@王伟 移动端账单账单页的 Figma 设计稿和跳转 Schema 确认一下",
      topicText: "移动端账单设计稿与跳转 Schema",
      targetUserIds: ["7002"],
      targetNames: ["王伟"],
    });

    // 1. 李晓东 replies without quoting -> matches Session B by given-name addressee, NOT newer Session A!
    const mXiaodong = inquiryStore.matchIncoming(
      {
        chatId: "g_starlight",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 30_000) / 1000),
        atMeDirect: true,
        atAll: false,
        mentionsOthers: false,
        senderId: "7008",
        senderName: "李晓东",
        content: "@我 刚查了下，是下游超时了",
      },
      { isGroupFollowUp: true },
    );
    assert.equal(mXiaodong?.id, inqB.id);

    // 2. 王伟 replies without quoting -> matches Session A by targetUserIds
    const mFeng = inquiryStore.matchIncoming(
      {
        chatId: "g_starlight",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 45_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
        senderId: "7002",
        senderName: "王伟",
        content: "已经更新好了",
      },
      { isGroupFollowUp: true },
    );
    assert.equal(mFeng?.id, inqA.id);

    // 3. A 3rd teammate replies with clear topic keywords -> routed by topic relevance
    const mThirdTopic = inquiryStore.matchIncoming(
      {
        chatId: "g_starlight",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 50_000) / 1000),
        atMeDirect: true,
        atAll: false,
        mentionsOthers: false,
        senderId: "7099",
        senderName: "王五",
        content: "@我 2026120819181488 这个 logid 我刚帮晓东看了，是参数缺失",
      },
      { isGroupFollowUp: false },
    );
    assert.equal(mThirdTopic?.id, inqB.id);

    // 4. Ambiguous generic reply from a 3rd teammate -> returns null instead of blindly hijacking to newest Session A
    const mAmbiguous = inquiryStore.matchIncoming(
      {
        chatId: "g_starlight",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 55_000) / 1000),
        atMeDirect: true,
        atAll: false,
        mentionsOthers: false,
        senderId: "7099",
        senderName: "王五",
        content: "@我 好的，我看下",
      },
      { isGroupFollowUp: false },
    );
    assert.equal(mAmbiguous, null);

    // 5. Same person targeted by BOTH sessions -> disambiguated by topic keywords, or null if ambiguous
    nowMs += 60_000;
    const inqB2 = inquiryStore.register({
      originAgentId: "session-logid-B",
      chatId: "g_starlight",
      chatName: "项目联调群",
      chatType: "group",
      sentMsgId: "msg_b_2",
      questionText: "@王伟 顺便看下 logid 2026120819181488 那个报错",
      targetUserIds: ["7002"],
      targetNames: ["王伟"],
    });
    const mFengLogid = inquiryStore.matchIncoming(
      {
        chatId: "g_starlight",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 10_000) / 1000),
        atMeDirect: true,
        atAll: false,
        mentionsOthers: false,
        senderId: "7002",
        senderName: "王伟",
        content: "@我 Figma 设计稿和 Schema 我刚同步完",
      },
      { isGroupFollowUp: false },
    );
    assert.equal(mFengLogid?.id, inqA.id);

    const mFengGeneric = inquiryStore.matchIncoming(
      {
        chatId: "g_starlight",
        chatType: "group",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 15_000) / 1000),
        atMeDirect: true,
        atAll: false,
        mentionsOthers: false,
        senderId: "7002",
        senderName: "王伟",
        content: "@我 收到 稍等",
      },
      { isGroupFollowUp: false },
    );
    assert.equal(mFengGeneric, null);
    assert.ok(inqB2.id);
  });

  it("stops hijacking unrelated P2P/group messages after 15m active window or from non-target group members, and supports trackReply=false & lark_untrack_chat", async () => {
    const dir = makeTempDir("lark-inquiry-anti-hijack-");
    let nowMs = 1_700_000_000_000;
    const inquiryStore = new OutboundInquiryStore(path.join(dir, "inquiries.json"), {
      now: () => nowMs,
    });

    // 1. P2P inquiry: within 15m short reply matches; after 15m unrelated reply does NOT hijack; relevant reply or quote still matches
    const dmInq = inquiryStore.register({
      originAgentId: "session-era",
      chatId: "dm_alice",
      chatName: "Alice",
      chatType: "p2p",
      sentMsgId: "msg_era_1",
      questionText: "帮升级下 ERA hooks v3.2.0 并跑 4.2 自检打卡",
      topicText: "ERA hooks 升级自检",
    });

    // 5 min later: short acknowledgement matches
    assert.equal(
      inquiryStore.matchIncoming({
        chatId: "dm_alice",
        chatType: "p2p",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 5 * 60_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
        content: "好嘞 稍等",
      })?.id,
      dmInq.id,
    );

    // 25 min later: completely unrelated message does NOT hijack
    assert.equal(
      inquiryStore.matchIncoming({
        chatId: "dm_alice",
        chatType: "p2p",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 25 * 60_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
        content: "晚上一起吃火锅吗",
      }),
      null,
    );

    // 25 min later: on-topic reply still routes back
    assert.equal(
      inquiryStore.matchIncoming({
        chatId: "dm_alice",
        chatType: "p2p",
        anchor: "",
        rootId: "",
        parentId: "",
        createTime: Math.floor((nowMs + 25 * 60_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
        content: "ERA hooks 自检跑完了",
      })?.id,
      dmInq.id,
    );

    // 25 min later: explicit quote of sentMsgId always routes back
    assert.equal(
      inquiryStore.matchIncoming({
        chatId: "dm_alice",
        chatType: "p2p",
        anchor: "msg_era_1",
        rootId: "msg_era_1",
        parentId: "msg_era_1",
        createTime: Math.floor((nowMs + 25 * 60_000) / 1000),
        atMeDirect: false,
        atAll: false,
        mentionsOthers: false,
        content: "搞定了",
      })?.id,
      dmInq.id,
    );

    // 2. Single-session group inquiry with explicit target: unrelated teammate @me does NOT hijack
    const grpInq = inquiryStore.register({
      originAgentId: "session-era",
      chatId: "g_team",
      chatName: "研发大群",
      chatType: "group",
      sentMsgId: "msg_grp_1",
      questionText: "@龙军 帮看下 ERA hooks 上报配置",
      targetUserIds: ["7001"],
      targetNames: ["龙军"],
    });

    assert.equal(
      inquiryStore.matchIncoming(
        {
          chatId: "g_team",
          chatType: "group",
          anchor: "",
          rootId: "",
          parentId: "",
          createTime: Math.floor((nowMs + 3 * 60_000) / 1000),
          atMeDirect: true,
          atAll: false,
          mentionsOthers: false,
          senderId: "7099",
          senderName: "王五",
          content: "@我 明天周会几点开",
        },
        { isGroupFollowUp: false },
      ),
      null,
    );

    // Target person replying within 15m DOES match
    assert.equal(
      inquiryStore.matchIncoming(
        {
          chatId: "g_team",
          chatType: "group",
          anchor: "",
          rootId: "",
          parentId: "",
          createTime: Math.floor((nowMs + 3 * 60_000) / 1000),
          atMeDirect: true,
          atAll: false,
          mentionsOthers: false,
          senderId: "7001",
          senderName: "龙军",
          content: "@我 马上看",
        },
        { isGroupFollowUp: false },
      )?.id,
      grpInq.id,
    );

    // 3. removeByChat & lark_untrack_chat registration
    assert.equal(SAFE_LARK_TOOL_NAMES.has("lark_untrack_chat"), true);
    assert.equal(GENERAL_LARK_TOOL_NAMES.has("lark_untrack_chat"), true);
    assert.equal(inquiryStore.removeByChat("dm_alice", "session-other"), 0);
    assert.equal(inquiryStore.removeByChat("dm_alice", "session-era"), 1);
    assert.equal(inquiryStore.listActive().some((i) => i.chatId === "dm_alice"), false);
  });
});
