import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import {
  buildInquiryReplyPrompt,
  LarkMessageBridge,
  resolveRecommendedReplyMode,
} from "../bridge";
import {
  hasExistingGroupThread,
  isMessageInThread,
  isTopicGroupChat,
  queryNewRows,
  readMessageThreadInfo,
  readRawMessageById,
  readRecentMessages,
  resolveChatMetaFromDb,
  resolveEffectiveReplyMode,
  searchLocalChatsDetailed,
} from "../sqlite-reader";
import { DraftStore } from "../store";
import { createLarkAgentTools } from "../tools";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-lark-thread-"));
  tempDirs.push(dir);
  return dir;
}

function createMessagesDb(dir: string): string {
  const dbPath = path.join(dir, "messages.db");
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
  `);

  const insChat = db.prepare(
    "INSERT INTO chats (chat_id, name, chat_type, updated_at) VALUES (?, ?, ?, ?)",
  );
  const insMsg = db.prepare(`
    INSERT INTO messages (
      msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id,
      sender_id, sender_name, msg_type, msg_type_name, content, content_data,
      position, create_time, direction
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 1. Normal group with BOTH:
  //    - an existing Feishu thread (root=m_root_thread, replies have position=-3)
  //    - an ordinary top-level quote reply (root=m_root_quote, reply has position=150)
  insChat.run("grp_normal", "三人研发群", 2, "2026-12-21 22:00:00");
  insMsg.run(
    "m_root_thread",
    "grp_normal",
    "三人研发群",
    2,
    "chat",
    "",
    "",
    "",
    "owner_1",
    "徐帅武",
    2,
    "POST",
    "刚把 CODEX_HOME 移出 /tmp 了",
    "",
    156,
    1797860000,
    "out",
  );
  insMsg.run(
    "m_thread_reply_1",
    "grp_normal",
    "三人研发群",
    2,
    "topic",
    "m_root_thread",
    "m_root_thread",
    "m_root_thread",
    "peer_liang",
    "梁嘉成",
    2,
    "POST",
    "@徐帅武 已把你加成维护者",
    "",
    -3,
    1797860100,
    "in",
  );
  insMsg.run(
    "m_thread_reply_2",
    "grp_normal",
    "三人研发群",
    2,
    "topic",
    "m_root_thread",
    "m_root_thread",
    "m_thread_reply_1",
    "peer_liang",
    "梁嘉成",
    2,
    "POST",
    "@徐帅武 在 App 38973 上跑了一遍，还有两个小问题",
    "",
    -3,
    1797860200,
    "in",
  );
  insMsg.run(
    "m_root_quote",
    "grp_normal",
    "三人研发群",
    2,
    "chat",
    "",
    "",
    "",
    "owner_1",
    "徐帅武",
    4,
    "TEXT",
    "这个接口今天发吗",
    "",
    157,
    1797860300,
    "out",
  );
  insMsg.run(
    "m_ordinary_quote",
    "grp_normal",
    "三人研发群",
    2,
    "topic",
    "m_root_quote",
    "m_root_quote",
    "m_root_quote",
    "peer_yuan",
    "袁凯军",
    4,
    "TEXT",
    "@徐帅武 今天发",
    "",
    158,
    1797860400,
    "in",
  );

  // 2. Modern Feishu topic group (chat_type=2, chatMode=THREAD_V2):
  //    LarkAgentX stores root posts with scope='topic', anchor=msg_id, root_id=''
  insChat.run("grp_modern_topic", "XAgent 方案和 Code Review", 2, "2026-12-21 22:05:00");
  insMsg.run(
    "m_tg_root",
    "grp_modern_topic",
    "XAgent 方案和 Code Review",
    2,
    "topic",
    "m_tg_root",
    "",
    "",
    "peer_wang",
    "王煌基",
    2,
    "POST",
    "请首审 MR !4112",
    "",
    9274,
    1797860500,
    "in",
  );
  insMsg.run(
    "m_tg_child",
    "grp_modern_topic",
    "XAgent 方案和 Code Review",
    2,
    "topic",
    "m_tg_root",
    "m_tg_root",
    "m_tg_root",
    "peer_mew",
    "Mew",
    2,
    "POST",
    "Working",
    "",
    9275,
    1797860600,
    "in",
  );

  db.close();
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("group thread continuation vs ordinary quote protection", () => {
  it("distinguishes existing normal-group threads (position < 0), ordinary quotes (position > 0), and modern THREAD_V2 topic groups", () => {
    const dir = createTempDir();
    const dbPath = createMessagesDb(dir);

    assert.equal(hasExistingGroupThread(dbPath, "grp_normal", "m_root_thread"), true);
    assert.equal(hasExistingGroupThread(dbPath, "grp_normal", "m_root_quote"), false);
    assert.equal(isTopicGroupChat(dbPath, "grp_normal"), false);
    assert.equal(isTopicGroupChat(dbPath, "grp_modern_topic"), true);

    // Chat metadata & search classify modern THREAD_V2 group as topic_group, normal group as group
    assert.equal(resolveChatMetaFromDb(dbPath, "grp_normal")?.chatType, "group");
    assert.equal(resolveChatMetaFromDb(dbPath, "grp_modern_topic")?.chatType, "topic_group");

    const searched = searchLocalChatsDetailed(dbPath, "", { limit: 10 });
    assert.equal(searched.find((c) => c.chatId === "grp_normal")?.chatType, "group");
    assert.equal(searched.find((c) => c.chatId === "grp_modern_topic")?.chatType, "topic_group");

    // queryNewRows & readRawMessageById classify rows accurately
    const batch = queryNewRows(dbPath, 0, "owner_1", new Set(["徐帅武"]), 50);
    const threadReply = batch.rows.find((r) => r.msgId === "m_thread_reply_2")!;
    const ordinaryQuote = batch.rows.find((r) => r.msgId === "m_ordinary_quote")!;
    const modernTopicRoot = batch.rows.find((r) => r.msgId === "m_tg_root")!;
    const modernTopicChild = batch.rows.find((r) => r.msgId === "m_tg_child")!;

    assert.equal(threadReply.chatType, "group");
    assert.equal(isMessageInThread(threadReply), true);
    assert.equal(ordinaryQuote.chatType, "group");
    assert.equal(isMessageInThread(ordinaryQuote), false);
    assert.equal(modernTopicRoot.chatType, "topic_group");
    assert.equal(isMessageInThread(modernTopicRoot), true);
    assert.equal(modernTopicChild.chatType, "topic_group");
    assert.equal(isMessageInThread(modernTopicChild), true);

    const rawModern = readRawMessageById(dbPath, "m_tg_child");
    assert.equal(rawModern?.chatType, "topic_group");

    const threadInfo = readMessageThreadInfo(dbPath, "m_thread_reply_2");
    assert.deepEqual(threadInfo, {
      chatId: "grp_normal",
      chatType: "group",
      anchor: "m_root_thread",
      inThread: true,
    });
    const quoteInfo = readMessageThreadInfo(dbPath, "m_ordinary_quote");
    assert.deepEqual(quoteInfo, {
      chatId: "grp_normal",
      chatType: "group",
      anchor: "m_root_quote",
      inThread: false,
    });

    // resolveEffectiveReplyMode guardrail
    assert.equal(
      resolveEffectiveReplyMode({
        dbPath,
        chatId: "grp_normal",
        chatType: "group",
        requestedMode: "thread",
        anchor: "m_root_thread",
      }),
      "thread",
    );
    assert.equal(
      resolveEffectiveReplyMode({
        dbPath,
        chatId: "grp_normal",
        chatType: "group",
        requestedMode: "thread",
        anchor: "m_root_quote",
      }),
      "quote",
    );
    assert.equal(
      resolveEffectiveReplyMode({
        dbPath,
        chatId: "grp_modern_topic",
        chatType: "group", // even if caller cached stale "group" chatType
        requestedMode: "thread",
        anchor: "m_tg_root",
      }),
      "thread",
    );
  });

  it("recommends thread reply for existing normal-group threads in resolveRecommendedReplyMode and buildInquiryReplyPrompt", () => {
    const dir = createTempDir();
    const dbPath = createMessagesDb(dir);
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      replyMode: "quote",
      replyInTopic: true,
    });
    const settingsTopicOff = larkInboxSettings.schema.parse({
      larkxHome: dir,
      replyMode: "quote",
      replyInTopic: false,
    });

    const batch = queryNewRows(dbPath, 0, "owner_1", new Set(["徐帅武"]), 50);
    const threadReply = batch.rows.find((r) => r.msgId === "m_thread_reply_2")!;
    const ordinaryQuote = batch.rows.find((r) => r.msgId === "m_ordinary_quote")!;
    const modernTopicChild = batch.rows.find((r) => r.msgId === "m_tg_child")!;

    assert.equal(resolveRecommendedReplyMode(settings, threadReply), "thread");
    assert.equal(resolveRecommendedReplyMode(settingsTopicOff, threadReply), "quote");
    assert.equal(resolveRecommendedReplyMode(settings, ordinaryQuote), "quote");
    assert.equal(resolveRecommendedReplyMode(settings, modernTopicChild), "thread");

    const inquiryBase = {
      id: "inq_1",
      originAgentId: "agent_fg",
      chatId: "grp_normal",
      chatName: "三人研发群",
      chatType: "group" as const,
      anchor: "",
      sentMsgId: "m_root_thread",
      questionText: "刚把 CODEX_HOME 移出 /tmp 了",
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      replyCount: 0,
    };

    const threadPrompt = buildInquiryReplyPrompt(inquiryBase, [threadReply]);
    assert.match(threadPrompt, /in_thread="true"/);
    assert.match(threadPrompt, /replyMode="thread", anchor="m_root_thread"/);

    const quotePrompt = buildInquiryReplyPrompt(inquiryBase, [ordinaryQuote]);
    assert.doesNotMatch(quotePrompt, /in_thread="true"/);
    assert.match(quotePrompt, /replyMode="quote", quoteMsgId="m_ordinary_quote"/);
  });

  it("continues existing group threads in lark_ask_chat and lark_read_messages while still blocking new threads on ordinary quotes", async () => {
    const dir = createTempDir();
    const dbPath = createMessagesDb(dir);
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      replyMode: "quote",
      replyInTopic: true,
    });

    // readRecentMessages flags in-thread messages
    const recent = readRecentMessages(dbPath, "grp_normal", 20);
    const recentThread = recent.find((m) => m.msgId === "m_thread_reply_2");
    const recentQuote = recent.find((m) => m.msgId === "m_ordinary_quote");
    assert.equal(recentThread?.inThread, true);
    assert.equal(recentQuote?.inThread, false);

    const store = new DraftStore(path.join(dir, "state.json"));
    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      dispatchToChat: async () => ({ ok: true, agentId: "a1", output: "ok" }),
      onStatusChange: () => {},
    });

    const sentCalls: Array<{ replyMode: string; anchor?: string; quoteMsgId?: string }> = [];
    const tools = createLarkAgentTools({
      server: {
        notifications: { send: async () => {} },
      } as unknown as Parameters<typeof createLarkAgentTools>[0]["server"],
      getSettings: () => settings,
      store,
      bridge,
      sendReply: async (_paths, _region, req) => {
        sentCalls.push({
          replyMode: req.replyMode,
          anchor: req.anchor,
          quoteMsgId: req.quoteMsgId,
        });
        return { ok: true, output: "ok", msgId: `sent_${sentCalls.length}` };
      },
    });

    const readTool = tools.find((t) => t.name === "lark_read_messages")!;
    const readRes = await readTool.execute(
      { chatId: "grp_normal", limit: 20 },
      { agent: { id: "agent_fg" } } as unknown as Parameters<typeof readTool.execute>[1],
    );
    assert.match(readRes.text ?? "", /\[msg_id=m_thread_reply_2\] \[话题内 anchor=m_root_thread\]/);
    assert.doesNotMatch(readRes.text ?? "", /\[msg_id=m_ordinary_quote\] \[话题内/);

    const askChat = tools.find((t) => t.name === "lark_ask_chat")!;
    const ctx = { agent: { id: "agent_fg" } } as unknown as Parameters<typeof askChat.execute>[1];

    // 1. Explicit replyMode="thread" on an existing normal-group thread -> preserved as thread!
    await askChat.execute(
      {
        chatId: "grp_normal",
        chatType: "group",
        text: "收到，这两个问题我马上修",
        replyMode: "thread",
        anchor: "m_root_thread",
        trackReply: true,
        reason: "continue thread",
      },
      ctx,
    );
    assert.deepEqual(sentCalls[0], {
      replyMode: "thread",
      anchor: "m_root_thread",
      quoteMsgId: undefined,
    });

    // 2. Agent passes replyMode="quote" targeting a message inside an existing thread -> auto-continues thread!
    await askChat.execute(
      {
        chatId: "grp_normal",
        chatType: "group",
        text: "补一个进展",
        replyMode: "quote",
        quoteMsgId: "m_thread_reply_2",
        anchor: "",
        trackReply: true,
        reason: "quote thread reply",
      },
      ctx,
    );
    assert.deepEqual(sentCalls[1], {
      replyMode: "thread",
      anchor: "m_root_thread",
      quoteMsgId: undefined,
    });

    // 3. Agent passes replyMode="thread" targeting an ordinary quote root (no existing thread) -> downgraded to quote!
    await askChat.execute(
      {
        chatId: "grp_normal",
        chatType: "group",
        text: "好的那我下午回归下",
        replyMode: "thread",
        anchor: "m_root_quote",
        trackReply: false,
        reason: "ordinary quote root",
      },
      ctx,
    );
    assert.deepEqual(sentCalls[2], {
      replyMode: "quote",
      anchor: undefined,
      quoteMsgId: "m_root_quote",
    });
  });

  it("continues P2P threads (chat_type=1, anchor='', root_id!=null, position<0) in bridge, lark_ask_chat, lark_upsert_draft, and lark_read_messages", async () => {
    const dir = createTempDir();
    const dbPath = createMessagesDb(dir);
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO chats (chat_id, name, chat_type, updated_at) VALUES (?, ?, ?, ?)").run(
      "p2p_liang",
      "梁嘉成",
      1,
      "2026-12-28 16:55:00",
    );
    const insMsg = db.prepare(`
      INSERT INTO messages (
        msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id,
        sender_id, sender_name, msg_type, msg_type_name, content, content_data,
        position, create_time, direction
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Root message sent by owner in P2P
    insMsg.run(
      "m_p2p_root",
      "p2p_liang",
      "梁嘉成",
      1,
      "chat",
      "",
      "",
      "",
      "owner_1",
      "徐帅武",
      4,
      "TEXT",
      "ci一直卡在 build_cache阶段 看下能不能跳过",
      "{}",
      169,
      1798447500,
      "out",
    );
    // Peer replies INSIDE the P2P thread: LarkAgentX stores scope='chat', anchor='', root_id=m_p2p_root, position=-3
    insMsg.run(
      "m_p2p_thread_reply",
      "p2p_liang",
      "梁嘉成",
      1,
      "chat",
      "",
      "m_p2p_root",
      "m_p2p_root",
      "peer_liang",
      "梁嘉成",
      4,
      "TEXT",
      "查了 MR !4557，如果你本地跑过 go test 可以先在下面补一句结果",
      "{}",
      -3,
      1798448061,
      "in",
    );
    // Ordinary top-level P2P quote reply (position > 0, NOT in thread)
    insMsg.run(
      "m_p2p_ordinary_quote",
      "p2p_liang",
      "梁嘉成",
      1,
      "chat",
      "",
      "m_p2p_root",
      "m_p2p_root",
      "peer_liang",
      "梁嘉成",
      4,
      "TEXT",
      "好的",
      "{}",
      170,
      1798448100,
      "in",
    );
    db.close();

    assert.equal(hasExistingGroupThread(dbPath, "p2p_liang", "m_p2p_root"), true);

    const batch = queryNewRows(dbPath, 0, "owner_1", new Set(["徐帅武"]), 100);
    const p2pThreadReply = batch.rows.find((r) => r.msgId === "m_p2p_thread_reply")!;
    const p2pOrdinaryQuote = batch.rows.find((r) => r.msgId === "m_p2p_ordinary_quote")!;
    assert.equal(p2pThreadReply.chatType, "p2p");
    assert.equal(p2pThreadReply.anchor, "m_p2p_root");
    assert.equal(isMessageInThread(p2pThreadReply), true);
    assert.equal(p2pOrdinaryQuote.anchor, "");
    assert.equal(isMessageInThread(p2pOrdinaryQuote), false);

    assert.deepEqual(readMessageThreadInfo(dbPath, "m_p2p_thread_reply"), {
      chatId: "p2p_liang",
      chatType: "p2p",
      anchor: "m_p2p_root",
      inThread: true,
    });
    assert.deepEqual(readMessageThreadInfo(dbPath, "m_p2p_ordinary_quote"), {
      chatId: "p2p_liang",
      chatType: "p2p",
      anchor: "",
      inThread: false,
    });

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      replyMode: "quote",
      replyInTopic: true,
      dmMode: "all_auto",
      autoReplyEnabled: true,
      autoReplyScope: "all",
    });
    assert.equal(resolveRecommendedReplyMode(settings, p2pThreadReply), "thread");
    assert.equal(resolveRecommendedReplyMode(settings, p2pOrdinaryQuote), "quote");

    const p2pInquiryPrompt = buildInquiryReplyPrompt(
      {
        id: "inq_p2p",
        originAgentId: "agent_fg",
        chatId: "p2p_liang",
        chatName: "梁嘉成",
        chatType: "p2p",
        anchor: "",
        sentMsgId: "m_p2p_root",
        questionText: "ci一直卡在 build_cache阶段",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
        replyCount: 0,
      },
      [p2pThreadReply],
    );
    assert.match(p2pInquiryPrompt, /in_thread="true"/);
    assert.match(p2pInquiryPrompt, /replyMode="thread", anchor="m_p2p_root"/);

    // readRecentMessages with anchor filter finds both the root and the P2P thread reply
    const scopedRecent = readRecentMessages(dbPath, "p2p_liang", 20, "m_p2p_root");
    assert.equal(scopedRecent.some((m) => m.msgId === "m_p2p_root"), true);
    const recentThreadMsg = scopedRecent.find((m) => m.msgId === "m_p2p_thread_reply");
    assert.equal(recentThreadMsg?.anchor, "m_p2p_root");
    assert.equal(recentThreadMsg?.inThread, true);

    const store = new DraftStore(path.join(dir, "state.json"));
    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      dispatchToChat: async () => ({ ok: true, agentId: "a1", output: "ok" }),
      onStatusChange: () => {},
    });
    const sentCalls: Array<{ replyMode: string; anchor?: string; quoteMsgId?: string }> = [];
    const tools = createLarkAgentTools({
      server: {
        notifications: { send: async () => {} },
      } as unknown as Parameters<typeof createLarkAgentTools>[0]["server"],
      getSettings: () => settings,
      store,
      bridge,
      pullSelfReactions: async () => ({ ok: true, byMessageId: {} }),
      sendReply: async (_paths, _region, req) => {
        sentCalls.push({
          replyMode: req.replyMode,
          anchor: req.anchor,
          quoteMsgId: req.quoteMsgId,
        });
        return { ok: true, output: "ok", msgId: `sent_${sentCalls.length}` };
      },
    });

    const ctx = { agent: { id: "agent_fg" } } as unknown as Parameters<
      ReturnType<typeof createLarkAgentTools>[number]["execute"]
    >[1];

    // 1. lark_ask_chat with quoteMsgId pointing to P2P thread reply -> auto-continues inside P2P thread
    const askChat = tools.find((t) => t.name === "lark_ask_chat")!;
    await askChat.execute(
      {
        chatId: "p2p_liang",
        chatType: "p2p",
        text: "刚在本地跑过全绿了",
        replyMode: "quote",
        quoteMsgId: "m_p2p_thread_reply",
        anchor: "",
        trackReply: true,
        reason: "reply in p2p thread",
      },
      ctx,
    );
    assert.deepEqual(sentCalls[0], {
      replyMode: "thread",
      anchor: "m_p2p_root",
      quoteMsgId: undefined,
    });

    // 2. lark_upsert_draft even if caller passes quote + empty anchor -> auto-continues inside P2P thread
    const upsertDraft = tools.find((t) => t.name === "lark_upsert_draft")!;
    await upsertDraft.execute(
      {
        chatId: "p2p_liang",
        chatType: "p2p",
        anchor: "",
        latestMsgId: "m_p2p_thread_reply",
        replyMode: "quote",
        draftText: "刚本地跑了 10 个包全绿",
        reasoning: "verified locally",
        suggestedAction: "reply",
        decision: "auto_answer",
        confidence: "high",
      },
      ctx,
    );
    assert.deepEqual(sentCalls[1], {
      replyMode: "thread",
      anchor: "m_p2p_root",
      quoteMsgId: "m_p2p_thread_reply",
    });
  });
});
