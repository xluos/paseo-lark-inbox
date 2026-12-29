import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import {
  buildInquiryReplyPrompt,
  describeInquiryReaction,
  isLowSignalInquiryReaction,
  LarkMessageBridge,
} from "../bridge";
import { OutboundInquiryStore } from "../inquiries";
import { readActiveReactionsForMessages } from "../sqlite-reader";
import { DraftStore } from "../store";
import { createLarkAgentTools } from "../tools";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-lark-inq-react-"));
  tempDirs.push(dir);
  return dir;
}

function setupTestDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      msg_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      chat_name TEXT DEFAULT '',
      chat_type INTEGER DEFAULT 2,
      scope TEXT DEFAULT 'chat',
      anchor TEXT DEFAULT '',
      root_id TEXT DEFAULT '',
      parent_id TEXT DEFAULT '',
      sender_id TEXT DEFAULT '',
      sender_name TEXT DEFAULT '',
      msg_type INTEGER DEFAULT 4,
      msg_type_name TEXT DEFAULT 'TEXT',
      content TEXT DEFAULT '',
      content_data TEXT DEFAULT '',
      position INTEGER DEFAULT 1,
      create_time INTEGER DEFAULT 0,
      direction TEXT DEFAULT 'in'
    );
    CREATE TABLE chats (
      chat_id TEXT PRIMARY KEY,
      name TEXT DEFAULT '',
      chat_type INTEGER DEFAULT 2
    );
    CREATE TABLE agent_sent (
      msg_id TEXT PRIMARY KEY,
      chat_id TEXT DEFAULT ''
    );
    CREATE TABLE reaction_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      msg_id TEXT NOT NULL,
      user_id TEXT DEFAULT '',
      reaction_type TEXT NOT NULL,
      is_cancelled INTEGER DEFAULT 0,
      update_time_ns INTEGER DEFAULT 0,
      create_time INTEGER DEFAULT 0
    );
  `);
  return db;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("tracked inquiry reaction backflow and message reaction visibility", () => {
  it("classifies low-signal chatter reactions vs actionable reactions", () => {
    assert.equal(isLowSignalInquiryReaction("DONE"), false);
    assert.equal(isLowSignalInquiryReaction("OK"), false);
    assert.equal(isLowSignalInquiryReaction("OnIt"), false);
    assert.equal(isLowSignalInquiryReaction("GoGoGo"), false);
    assert.equal(isLowSignalInquiryReaction("THUMBSUP"), false);
    assert.equal(isLowSignalInquiryReaction("NO"), false);

    assert.equal(isLowSignalInquiryReaction("LOL"), true);
    assert.equal(isLowSignalInquiryReaction("LAUGH"), true);
    assert.equal(isLowSignalInquiryReaction("APPLAUSE"), true);
    assert.equal(isLowSignalInquiryReaction("HEART"), true);

    assert.equal(describeInquiryReaction("DONE"), "已完成/收到");
    assert.equal(describeInquiryReaction("OnIt"), "正在处理");
  });

  it("matches reactions strictly to tracked sentMsgId / previousQuotes and enforces group targets", () => {
    const dir = createTempDir();
    const store = new OutboundInquiryStore(path.join(dir, "inquiries.json"));

    const first = store.register({
      originAgentId: "agent_perm",
      chatId: "chat_group_1",
      chatName: "全流程工作流",
      chatType: "group",
      sentMsgId: "msg_sent_old",
      questionText: "@马羽 先帮我看下这个链接",
      targetUserIds: ["6982010706300289052"],
      targetNames: ["马羽"],
    });
    const latest = store.register({
      originAgentId: "agent_perm",
      chatId: "chat_group_1",
      chatName: "全流程工作流",
      chatType: "group",
      sentMsgId: "msg_sent_39960",
      questionText: "@马羽 查 39960 现在报无权限，麻烦帮我加下成员权限",
      targetUserIds: ["6982010706300289052"],
      targetNames: ["马羽"],
    });
    assert.notEqual(first.id, latest.id);

    // Target user reacting to latest sentMsgId -> matches
    assert.equal(
      store.matchReaction({
        msgId: "msg_sent_39960",
        senderId: "6982010706300289052",
        senderName: "马羽",
      })?.id,
      latest.id,
    );
    // Target user reacting to previousQuotes sentMsgId -> matches
    assert.equal(
      store.matchReaction({
        msgId: "msg_sent_old",
        senderId: "6982010706300289052",
        senderName: "马羽",
      })?.id,
      latest.id,
    );
    // Unrelated group member reacting to targeted inquiry -> ignored
    assert.equal(
      store.matchReaction({
        msgId: "msg_sent_39960",
        senderId: "9999999",
        senderName: "路人甲",
      }),
      null,
    );
    // Untracked message -> ignored
    assert.equal(
      store.matchReaction({
        msgId: "msg_untracked_1",
        senderId: "6982010706300289052",
        senderName: "马羽",
      }),
      null,
    );

    // P2P inquiry without explicit targets -> matches peer directly
    const p2pInq = store.register({
      originAgentId: "agent_dm",
      chatId: "chat_dm_1",
      chatName: "尹潇",
      chatType: "p2p",
      sentMsgId: "msg_dm_sent_1",
      questionText: "你浏览器统一挂这条泳道就行",
    });
    assert.equal(
      store.matchReaction({
        msgId: "msg_dm_sent_1",
        senderId: "6948230081919664130",
        senderName: "尹潇",
      })?.id,
      p2pInq.id,
    );
  });

  it("routes tracked inquiry DONE reaction directly to origin agent, ignores untracked/low-signal/cancelled reactions, and works even when reactionTriggerEnabled=false", async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "messages.db");
    const db = setupTestDb(dbPath);
    const nowSec = Math.floor(Date.now() / 1000);

    writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({ user_id: "owner_1", name: "徐帅武", cookies: { session: "ok" } }),
    );

    db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "msg_ctx_mayu",
      "chat_wf",
      "全流程工作流",
      2,
      "chat",
      "",
      "6982010706300289052",
      "马羽",
      "@徐帅武 https://example.com/ses_1",
      1,
      nowSec - 120,
      "in",
    );
    db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "msg_sent_39960",
      "chat_wf",
      "全流程工作流",
      2,
      "chat",
      "",
      "owner_1",
      "徐帅武",
      "@马羽 查 39960 现在报无权限，麻烦帮我加下成员权限",
      2,
      nowSec - 60,
      "out",
    );
    db.prepare("INSERT INTO agent_sent (msg_id, chat_id) VALUES (?, ?)").run(
      "msg_sent_39960",
      "chat_wf",
    );

    const inquiryStore = new OutboundInquiryStore(path.join(dir, "inquiries.json"));
    inquiryStore.register({
      originAgentId: "agent_origin_39960",
      chatId: "chat_wf",
      chatName: "全流程工作流",
      chatType: "group",
      sentMsgId: "msg_sent_39960",
      questionText: "@马羽 查 39960 现在报无权限，麻烦帮我加下成员权限",
      targetUserIds: ["6982010706300289052"],
      targetNames: ["马羽"],
    });

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      debounceSeconds: 60,
      maxWaitSeconds: 120,
      reactionTriggerEnabled: false,
      includeBots: true,
    });

    const inquiryDispatches: Array<{ agentId: string; prompt: string }> = [];
    const chatDispatches: string[] = [];
    let preRouteCalls = 0;

    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      matchInquiry: (msg, isGroupFollowUp) =>
        inquiryStore.matchIncoming(msg, { isGroupFollowUp }),
      matchInquiryReaction: (params) => inquiryStore.matchReaction(params),
      preRoute: async () => {
        preRouteCalls += 1;
        return { action: "ignore", reason: "should not run for reaction-only inquiry" };
      },
      dispatchToInquiry: async ({ inquiry, prompt }) => {
        inquiryDispatches.push({ agentId: inquiry.originAgentId, prompt });
        return { ok: true, output: "ok" };
      },
      dispatchToChat: async ({ prompt }) => {
        chatDispatches.push(prompt);
        return { ok: true, agentId: "chat_agent", output: "ok" };
      },
      onStatusChange: () => {},
    });

    // Initialize cursor
    await bridge.pollOnce(false);

    // 1. Untracked message reaction -> ignored
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 100, ?)`,
    ).run("msg_ctx_mayu", "6982010706300289052", "DONE", nowSec);

    // 2. Low-signal LOL on tracked message -> ignored
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 101, ?)`,
    ).run("msg_sent_39960", "6982010706300289052", "LOL", nowSec);

    // 3. Unrelated user DONE on targeted group inquiry -> ignored
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 102, ?)`,
    ).run("msg_sent_39960", "888888", "DONE", nowSec);

    // 4. Target user adds GoGoGo, cancels GoGoGo, then adds DONE within debounce window
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 103, ?)`,
    ).run("msg_sent_39960", "6982010706300289052", "GoGoGo", nowSec);
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 1, 104, ?)`,
    ).run("msg_sent_39960", "6982010706300289052", "GoGoGo", nowSec);
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 105, ?)`,
    ).run("msg_sent_39960", "6982010706300289052", "DONE", nowSec);

    await bridge.pollOnce(true);

    assert.equal(preRouteCalls, 0);
    assert.equal(chatDispatches.length, 0);
    assert.equal(inquiryDispatches.length, 1);
    assert.equal(inquiryDispatches[0].agentId, "agent_origin_39960");
    assert.ok(inquiryDispatches[0].prompt.includes("<feishu_inquiry_reactions count=\"1\">"));
    assert.ok(inquiryDispatches[0].prompt.includes("name=\"马羽\""));
    assert.ok(inquiryDispatches[0].prompt.includes("code=\"DONE\" meaning=\"已完成/收到\""));
    assert.equal(inquiryDispatches[0].prompt.includes('code="GoGoGo"'), false);

    // 5. Reaction added then cancelled before flush -> nothing dispatched
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 106, ?)`,
    ).run("msg_sent_39960", "6982010706300289052", "OnIt", nowSec + 1);
    await bridge.pollOnce(false);
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 1, 107, ?)`,
    ).run("msg_sent_39960", "6982010706300289052", "OnIt", nowSec + 2);
    await bridge.pollOnce(true);

    assert.equal(inquiryDispatches.length, 1);
    db.close();
  });

  it("coalesces a reaction and a follow-up text reply within the same debounce window into one inquiry prompt", async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "messages.db");
    const db = setupTestDb(dbPath);
    const nowSec = Math.floor(Date.now() / 1000);

    writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({ user_id: "owner_1", name: "徐帅武", cookies: { session: "ok" } }),
    );

    db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "msg_sent_dm_1",
      "chat_dm_mayu",
      "马羽",
      1,
      "chat",
      "",
      "owner_1",
      "徐帅武",
      "麻烦帮我加下 39960 权限",
      1,
      nowSec - 30,
      "out",
    );

    const inquiryStore = new OutboundInquiryStore(path.join(dir, "inquiries.json"));
    const inquiry = inquiryStore.register({
      originAgentId: "agent_coalesce",
      chatId: "chat_dm_mayu",
      chatName: "马羽",
      chatType: "p2p",
      sentMsgId: "msg_sent_dm_1",
      questionText: "麻烦帮我加下 39960 权限",
    });

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      debounceSeconds: 60,
      maxWaitSeconds: 120,
      includeBots: true,
    });

    const dispatches: string[] = [];
    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      matchInquiry: (msg, isGroupFollowUp) =>
        inquiryStore.matchIncoming(msg, { isGroupFollowUp }),
      matchInquiryReaction: (params) => inquiryStore.matchReaction(params),
      dispatchToInquiry: async ({ prompt }) => {
        dispatches.push(prompt);
        return { ok: true, output: "ok" };
      },
      dispatchToChat: async () => ({ ok: true, agentId: "chat_agent", output: "ok" }),
      onStatusChange: () => {},
    });

    await bridge.pollOnce(false);

    // Peer reacts DONE first, then sends a text reply in the same debounce window
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 200, ?)`,
    ).run("msg_sent_dm_1", "6982010706300289052", "DONE", nowSec);
    await bridge.pollOnce(false);

    db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, parent_id, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "msg_reply_text_1",
      "chat_dm_mayu",
      "马羽",
      1,
      "chat",
      "",
      "msg_sent_dm_1",
      "6982010706300289052",
      "马羽",
      "加好了你再试下",
      2,
      nowSec + 2,
      "in",
    );

    await bridge.pollOnce(true);

    assert.equal(dispatches.length, 1);
    assert.ok(dispatches[0].includes("<feishu_inquiry_replies count=\"1\">"));
    assert.ok(dispatches[0].includes("加好了你再试下"));
    assert.ok(dispatches[0].includes("<feishu_inquiry_reactions count=\"1\">"));
    assert.ok(dispatches[0].includes("code=\"DONE\""));

    // Sanity check direct helper for pure-reaction prompt
    const purePrompt = buildInquiryReplyPrompt(inquiry, [], undefined, [
      {
        eventId: 1,
        msgId: "msg_sent_dm_1",
        userId: "6982010706300289052",
        userName: "马羽",
        reactionType: "OnIt",
        createTime: nowSec,
      },
    ]);
    assert.ok(purePrompt.includes("表情回应"));
    assert.ok(purePrompt.includes("code=\"OnIt\" meaning=\"正在处理\""));
    db.close();
  });

  it("exposes active (non-cancelled) reactions in readActiveReactionsForMessages and lark_read_messages", async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "messages.db");
    const db = setupTestDb(dbPath);
    const nowSec = Math.floor(Date.now() / 1000);

    db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("m_1", "chat_1", "研发群", 2, "chat", "", "u_mayu", "马羽", "看下权限", 1, nowSec - 20, "in");
    db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("m_2", "chat_1", "研发群", 2, "chat", "", "u_owner", "徐帅武", "麻烦加一下", 2, nowSec - 10, "out");

    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, 0, 1, ?), (?, ?, ?, 1, 2, ?), (?, ?, ?, 0, 3, ?)`,
    ).run(
      "m_2",
      "u_mayu",
      "GoGoGo",
      nowSec - 5,
      "m_2",
      "u_mayu",
      "GoGoGo",
      nowSec - 3,
      "m_2",
      "u_mayu",
      "DONE",
      nowSec - 2,
    );

    const activeMap = readActiveReactionsForMessages(dbPath, ["m_1", "m_2"]);
    assert.equal(activeMap.has("m_1"), false);
    assert.deepEqual(activeMap.get("m_2"), [
      { userId: "u_mayu", userName: "马羽", reactionType: "DONE", createTime: nowSec - 2 },
    ]);

    const settings = larkInboxSettings.schema.parse({ larkxHome: dir });
    const draftStore = new DraftStore(path.join(dir, "state.json"));
    const tools = createLarkAgentTools({
      server: {} as never,
      getSettings: () => settings,
      store: draftStore,
      bridge: { getRecentBatch: () => undefined } as never,
      inquiryStore: new OutboundInquiryStore(path.join(dir, "inquiries.json")),
    });

    const readTool = tools.find((t) => t.name === "lark_read_messages")!;
    const res = await readTool.execute({ chatId: "chat_1", limit: 10 }, {} as never);
    assert.ok((res.text ?? "").includes("[表情: 马羽 DONE]"));
    assert.equal((res.text ?? "").includes("GoGoGo"), false);
    const msgs = (res.structuredContent as { messages: Array<{ msgId: string; reactions?: unknown[] }> })
      .messages;
    const m2 = msgs.find((m) => m.msgId === "m_2");
    assert.deepEqual(m2?.reactions, [
      { userId: "u_mayu", userName: "马羽", reactionType: "DONE", createTime: nowSec - 2 },
    ]);
    db.close();
  });
});
