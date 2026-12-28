import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { buildHandoffPrompt, matchesMessageTriggerRules } from "../bridge";
import { ChatAgentRouter } from "../chat-agents";
import { resolvePaths } from "../paths";
import {
  checkGroupFollowUpSignal,
  hasOwnerManualReplyAfter,
  readChatTimeline,
  type RawLarkMessage,
} from "../sqlite-reader";
import { DraftStore } from "../store";
import { HUMAN_STYLE_RULES } from "../tools";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createGroupDbFixture(): string {
  const dir = makeTempDir("lark-followup-db-");
  const dbPath = path.join(dir, "messages.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      msg_id TEXT,
      chat_id TEXT,
      chat_name TEXT,
      chat_type INTEGER,
      anchor TEXT,
      root_id TEXT,
      parent_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      msg_type INTEGER,
      content TEXT,
      create_time INTEGER,
      direction TEXT
    );
    CREATE TABLE agent_sent (
      msg_id TEXT PRIMARY KEY,
      chat_id TEXT
    );
  `);

  const ins = db.prepare(
    `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, anchor, root_id, parent_id, sender_id, sender_name, msg_type, content, create_time, direction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // Exact 前端研发群 real-world sequence
  ins.run("m1", "g1", "前端研发群", 2, "", "", "", "u_zhan", "李华", 4, "@张明 上线了吗？", 1000, "in");
  ins.run("m2_manual", "g1", "前端研发群", 2, "", "", "", "u_me", "张明", 4, "没 策略还没定价", 1130, "out");
  ins.run("m3_ai", "g1", "前端研发群", 2, "m1", "m1", "m1", "u_me", "张明", 4, "还没上", 1140, "out");
  db.prepare("INSERT INTO agent_sent (msg_id, chat_id) VALUES (?, ?)").run("m3_ai", "g1");
  ins.run("m4_followup", "g1", "前端研发群", 2, "", "", "", "u_zhan", "李华", 4, "那我不管这个样式了，你做了的话", 1166, "in");
  // Quote reply directly to m2_manual later
  ins.run("m5_quote", "g1", "前端研发群", 2, "", "", "m2_manual", "u_other", "姚路行", 4, "好的明白了", 2500, "in");
  // Stale unrelated chatter much later
  ins.run("m6_stale", "g1", "前端研发群", 2, "", "", "", "u_other2", "路人", 4, "中午吃什么", 5000, "in");

  db.close();
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("owner manual reply guard & group follow-up detection", () => {
  it("detects owner manual reply after incoming message and ignores agent_sent", () => {
    const dbPath = createGroupDbFixture();

    // After m1 (ts=1000), owner sent m2_manual (ts=1130) -> detected!
    const check1 = hasOwnerManualReplyAfter(dbPath, {
      chatId: "g1",
      afterCreateTime: 1000,
      myUserId: "u_me",
      excludeMsgIds: ["m1"],
    });
    assert.equal(check1.replied, true);
    assert.equal(check1.msgId, "m2_manual");

    // After ts=1135, only m3_ai (in agent_sent) exists -> NOT a manual reply!
    const check2 = hasOwnerManualReplyAfter(dbPath, {
      chatId: "g1",
      afterCreateTime: 1135,
      myUserId: "u_me",
    });
    assert.equal(check2.replied, false);
  });

  it("detects group follow-ups (recent_conversation & reply_to_me) and skips @others / stale chatter", () => {
    const dbPath = createGroupDbFixture();

    // m4_followup (26s after my reply, same sender 李华, no @)
    const fu1 = checkGroupFollowUpSignal(
      dbPath,
      {
        id: 4,
        chatId: "g1",
        senderId: "u_zhan",
        parentId: "",
        rootId: "",
        anchor: "",
        createTime: 1166,
        mentionsOthers: false,
      },
      "u_me",
    );
    assert.equal(fu1.isFollowUp, true);
    assert.equal(fu1.reason, "recent_conversation");

    // Same message but explicitly @-mentioning someone else -> rejected!
    const fuMentionOther = checkGroupFollowUpSignal(
      dbPath,
      {
        id: 4,
        chatId: "g1",
        senderId: "u_zhan",
        parentId: "",
        rootId: "",
        anchor: "",
        createTime: 1166,
        mentionsOthers: true,
      },
      "u_me",
    );
    assert.equal(fuMentionOther.isFollowUp, false);

    // Direct quote reply to m2_manual -> reply_to_me
    const fuQuote = checkGroupFollowUpSignal(
      dbPath,
      {
        id: 5,
        chatId: "g1",
        senderId: "u_other",
        parentId: "m2_manual",
        rootId: "",
        anchor: "",
        createTime: 2500,
        mentionsOthers: false,
      },
      "u_me",
    );
    assert.equal(fuQuote.isFollowUp, true);
    assert.equal(fuQuote.reason, "reply_to_me");

    // Stale unrelated message much later -> false
    const fuStale = checkGroupFollowUpSignal(
      dbPath,
      {
        id: 6,
        chatId: "g1",
        senderId: "u_other2",
        parentId: "",
        rootId: "",
        anchor: "",
        createTime: 5000,
        mentionsOthers: false,
      },
      "u_me",
    );
    assert.equal(fuStale.isFollowUp, false);

    // Trigger rule integration
    const settings = larkInboxSettings.schema.parse({});
    assert.equal(
      matchesMessageTriggerRules(
        settings,
        {
          chatType: "group",
          chatId: "g1",
          senderId: "u_zhan",
          senderName: "李华",
          content: "那我不管这个样式了，你做了的话",
          atMe: false,
          atMeDirect: false,
          atAll: false,
        },
        false,
        false,
        true,
      ),
      true,
    );
  });

  it("isolates topic_group / thread follow-up detection and timeline reads by anchor", () => {
    const dir = makeTempDir("lark-topic-isolation-db-");
    const dbPath = path.join(dir, "messages.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT,
        chat_id TEXT,
        chat_name TEXT,
        chat_type INTEGER,
        anchor TEXT,
        root_id TEXT,
        parent_id TEXT,
        sender_id TEXT,
        sender_name TEXT,
        msg_type INTEGER,
        content TEXT,
        content_data TEXT,
        position INTEGER,
        create_time INTEGER,
        direction TEXT
      );
      CREATE TABLE agent_sent (msg_id TEXT PRIMARY KEY);
    `);

    const insert = db.prepare(`
      INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, anchor, root_id, parent_id, sender_id, sender_name, msg_type, content, content_data, position, create_time, direction)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 4, ?, '', 1, ?, ?)
    `);

    // Topic A (MR !4557): started by someone else, owner participated at t=1010
    insert.run("topic_a_root", "tg1", "XAgent 方案和 Code Review", 3, "topic_a_root", "", "", "u_other", "张三", "MR !4557 讨论串", 1000, "in");
    // Topic B (MR !4577): someone else started a totally separate topic at t=1005
    insert.run("topic_b_root", "tg1", "XAgent 方案和 Code Review", 3, "topic_b_root", "", "", "u_han", "韩孟男", "请审核 MR !4577", 1005, "in");
    // Owner replies in Topic A at t=1010
    insert.run("topic_a_me", "tg1", "XAgent 方案和 Code Review", 3, "topic_a_root", "topic_a_root", "topic_a_root", "u_me", "徐帅武", "@李洋 看下这个交互", 1010, "out");
    // 12 seconds later (t=1022), Wang replies in Topic B (where owner never participated)
    insert.run("topic_b_wang", "tg1", "XAgent 方案和 Code Review", 3, "topic_b_root", "topic_b_root", "topic_b_root", "u_wang", "王立夫", "#cr一下这个代码", 1022, "in");
    // 20 seconds later (t=1030), Li replies in Topic A (where owner DID participate)
    insert.run("topic_a_li", "tg1", "XAgent 方案和 Code Review", 3, "topic_a_root", "topic_a_root", "topic_a_root", "u_li", "李洋", "交互没问题", 1030, "in");

    // Normal group g2: owner spoke inside a sub-thread, then someone speaks in main stream 10s later
    insert.run("g2_thread_me", "g2", "研发群", 2, "g2_thread_root", "g2_thread_root", "g2_thread_root", "u_me", "徐帅武", "子话题里的回复", 2000, "out");
    insert.run("g2_main_other", "g2", "研发群", 2, "", "", "", "u_other", "张三", "主群里聊别的事", 2010, "in");
    db.close();

    // Topic B message must NOT cross-match owner's message in Topic A via recent_conversation
    const crossTopic = checkGroupFollowUpSignal(
      dbPath,
      {
        id: 4,
        chatId: "tg1",
        chatType: "topic_group",
        senderId: "u_wang",
        parentId: "topic_b_root",
        rootId: "topic_b_root",
        anchor: "topic_b_root",
        createTime: 1022,
        mentionsOthers: false,
      },
      "u_me",
    );
    assert.equal(crossTopic.isFollowUp, false);
    assert.equal(crossTopic.reason, null);

    // Same Topic A follow-up still matches topic_followup
    const sameTopic = checkGroupFollowUpSignal(
      dbPath,
      {
        id: 5,
        chatId: "tg1",
        chatType: "topic_group",
        senderId: "u_li",
        parentId: "topic_a_root",
        rootId: "topic_a_root",
        anchor: "topic_a_root",
        createTime: 1030,
        mentionsOthers: false,
      },
      "u_me",
    );
    assert.equal(sameTopic.isFollowUp, true);
    assert.equal(sameTopic.reason, "topic_followup");

    // Normal group main stream must NOT cross-match owner's reply inside a sub-thread
    const subThreadLeak = checkGroupFollowUpSignal(
      dbPath,
      {
        id: 7,
        chatId: "g2",
        chatType: "group",
        senderId: "u_other",
        parentId: "",
        rootId: "",
        anchor: "",
        createTime: 2010,
        mentionsOthers: false,
      },
      "u_me",
    );
    assert.equal(subThreadLeak.isFollowUp, false);
    assert.equal(subThreadLeak.reason, null);

    // readChatTimeline with anchor returns ONLY messages from that topic
    const topicATimeline = readChatTimeline(dbPath, "tg1", {
      myUserId: "u_me",
      anchor: "topic_a_root",
      limit: 10,
    });
    assert.deepEqual(
      topicATimeline.messages.map((m) => m.msgId),
      ["topic_a_root", "topic_a_me", "topic_a_li"],
    );

    const topicBTimeline = readChatTimeline(dbPath, "tg1", {
      myUserId: "u_me",
      anchor: "topic_b_root",
      limit: 10,
    });
    assert.deepEqual(
      topicBTimeline.messages.map((m) => m.msgId),
      ["topic_b_root", "topic_b_wang"],
    );
  });

  it("manages processing draft lifecycle and cancellation guard in DraftStore", () => {
    const dir = makeTempDir("lark-processing-store-");
    const store = new DraftStore(path.join(dir, "state.json"));
    const msg = {
      msgId: "m100",
      senderId: "u1",
      senderName: "李华",
      content: "@张明 上线了吗",
      timestamp: 1000,
      atMe: true,
    };

    const proc = store.upsertProcessing({
      chatId: "g1",
      chatName: "前端研发群",
      chatType: "group",
      anchor: "",
      latestMsgId: "m100",
      replyMode: "quote",
      messages: [msg],
    });
    assert.equal(proc.status, "processing");
    assert.equal(store.list()[0].status, "processing");

    // Transitions processing -> pending cleanly without duplicating
    const { draft, merged } = store.upsertPending({
      chatId: "g1",
      chatName: "前端研发群",
      chatType: "group",
      anchor: "",
      latestMsgId: "m100",
      replyMode: "quote",
      messages: [msg],
      draftText: "还没上",
      reasoning: "查了泳道状态",
      suggestedAction: "reply",
      agentId: "agent-1",
    });
    assert.equal(draft.id, proc.id);
    assert.equal(draft.status, "pending");
    assert.equal(merged, false);

    // Cancellation guard
    store.markIgnored(draft.id, "取消");
    assert.equal(store.wasCancelledForBatch("g1", "", "m100"), true);
  });

  it("includes plain-language detail-level guidance and group_followup prompt instructions", () => {
    assert.ok(HUMAN_STYLE_RULES.includes("信息颗粒度控制"));
    assert.ok(HUMAN_STYLE_RULES.includes("完整 URL"));

    const sampleMsg: RawLarkMessage = {
      id: 4,
      msgId: "m4",
      chatId: "g1",
      chatName: "前端研发群",
      chatTypeNum: 2,
      chatType: "group",
      scope: "chat",
      anchor: "",
      rootId: "",
      parentId: "",
      senderId: "u_zhan",
      senderName: "李华",
      msgType: 4,
      msgTypeName: "TEXT",
      content: "那我不管这个样式了，你做了的话",
      contentData: "{}",
      position: 4,
      createTime: 1166,
      direction: "in",
      atMe: false,
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    };
    const prompt = buildHandoffPrompt(
      [sampleMsg],
      "direct",
      null,
      larkInboxSettings.schema.parse({}),
      undefined,
      undefined,
      "recent_conversation",
    );
    assert.ok(prompt.includes("group_followup:recent_conversation"));
    assert.ok(prompt.includes("群聊续聊提醒"));
  });

  it("creates per-chat agent inside bound Paseo workspace and rotates on workspace switch", async () => {
    const dir = makeTempDir("lark-ws-router-");
    const wsDirA = makeTempDir("lark-ws-a-");
    const wsDirB = makeTempDir("lark-ws-b-");
    const router = new ChatAgentRouter(path.join(dir, "agents.json"));

    const createdCalls: Array<{ viaWorkspace?: string; cwd?: string }> = [];
    const archivedIds: string[] = [];
    let nextId = 1;

    const mockPaseo = {
      providers: {
        listModels: async () => ({ models: [{ id: "gpt-6.2-sol", label: "gpt", isDefault: true }] }),
        listModes: async () => ({ modes: [{ id: "full-access", label: "Full Access" }] }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          agents: {
            create: async () => {
              createdCalls.push({ viaWorkspace: wsId });
              return { id: `agent-${nextId++}` };
            },
          },
        }),
      },
      agents: {
        create: async (opts: { cwd: string }) => {
          createdCalls.push({ cwd: opts.cwd });
          return { id: `agent-${nextId++}` };
        },
        ref: (id: string) => ({
          send: async () => {},
          archive: async () => {
            archivedIds.push(id);
          },
          timeline: { refetch: async () => ({ entries: [], hasOlder: false }) },
        }),
      },
    };
    router.attachPaseo(mockPaseo as never);

    const settingsA = larkInboxSettings.schema.parse({
      larkxHome: dir,
      defaultProvider: "codex/gpt-6.2-sol",
      defaultWorkspaceCwd: wsDirA,
      chatWorkspaces: {
        g1: { workspaceId: "ws-alpha", cwd: wsDirA, label: "Alpha" },
      },
    });
    const paths = resolvePaths(settingsA);

    const r1 = await router.sendToChat({
      chatId: "g1",
      chatName: "前端研发群",
      prompt: "hi",
      settings: settingsA,
      paths,
    });
    assert.equal(r1.ok, true);
    assert.equal(createdCalls[0]?.viaWorkspace, "ws-alpha");

    // Switch g1 to ws-beta -> archives agent-1 and creates agent-2 in ws-beta!
    const settingsB = larkInboxSettings.schema.parse({
      larkxHome: dir,
      defaultProvider: "codex/gpt-6.2-sol",
      defaultWorkspaceCwd: wsDirA,
      chatWorkspaces: {
        g1: { workspaceId: "ws-beta", cwd: wsDirB, label: "Beta" },
      },
    });
    const r2 = await router.sendToChat({
      chatId: "g1",
      chatName: "前端研发群",
      prompt: "hi again",
      settings: settingsB,
      paths,
    });
    assert.equal(r2.ok, true);
    assert.equal(createdCalls[1]?.viaWorkspace, "ws-beta");
    assert.deepEqual(archivedIds, ["agent-1"]);
  });

  it("routes directly to a bound Paseo session (agentId) and falls back if archived", async () => {
    const dir = makeTempDir("lark-session-router-");
    const wsDir = makeTempDir("lark-session-ws-");
    const router = new ChatAgentRouter(path.join(dir, "agents.json"));

    const sentTo: Array<{ id: string; prompt: string }> = [];
    const createdCalls: Array<{ cwd?: string }> = [];
    let boundAlive = true;

    const mockPaseo = {
      providers: {
        listModels: async () => ({ models: [{ id: "gpt-6.2-sol", label: "gpt", isDefault: true }] }),
        listModes: async () => ({ modes: [{ id: "full-access", label: "Full Access" }] }),
      },
      agents: {
        create: async (opts: { cwd: string }) => {
          createdCalls.push({ cwd: opts.cwd });
          return { id: "agent-fallback-1" };
        },
        ref: (id: string) => ({
          send: async (prompt: string) => {
            if (id === "session-existing" && !boundAlive) {
              throw new Error("Agent not found");
            }
            sentTo.push({ id, prompt });
          },
          archive: async () => {},
          timeline: { refetch: async () => ({ entries: [], hasOlder: false }) },
        }),
      },
    };
    router.attachPaseo(mockPaseo as never);

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      sessionMode: "shared",
      targetAgentId: "shared-default",
      defaultProvider: "codex/gpt-6.2-sol",
      defaultWorkspaceCwd: wsDir,
      chatWorkspaces: {
        g1: { workspaceId: "", agentId: "session-existing", cwd: wsDir, label: "前端研发群研发会话" },
      },
    });
    const paths = resolvePaths(settings);

    const r1 = await router.sendToChat({
      chatId: "g1",
      chatName: "前端研发群",
      prompt: "帮看下构建",
      settings,
      paths,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.agentId, "session-existing");
    assert.equal(sentTo[0]?.id, "session-existing");
    assert.equal(createdCalls.length, 0);

    // If bound session was archived externally, falls back to creating in cwd cleanly
    boundAlive = false;
    const r2 = await router.sendToChat({
      chatId: "g1",
      chatName: "前端研发群",
      prompt: "再看下",
      settings,
      paths,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.agentId, "agent-fallback-1");
    assert.equal(createdCalls[0]?.cwd, wsDir);
  });
});
