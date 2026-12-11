import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import {
  buildSelfCommandPrompt,
  isStrictSelfChatMessage,
  matchSelfCommandPrefix,
} from "../bridge";
import { resolvePaths } from "../paths";
import {
  SELF_COMMAND_DONE_REACTION,
  SELF_COMMAND_PROCESSING_REACTION,
  SelfCommandReactionTracker,
} from "../self-command-reaction";
import { readMessageById, type RawLarkMessage } from "../sqlite-reader";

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

describe("owner self-command prefix", () => {
  it("provides expected defaults in settings schema", () => {
    const parsed = larkInboxSettings.schema.parse({});
    assert.equal(parsed.selfCommandPrefixes, "/ai");
    assert.equal(parsed.selfCommandAutoRecall, false);
  });

  it("matches custom prefixes with boundary checks, rich-text cleanup, and longest-first order", () => {
    assert.deepEqual(matchSelfCommandPrefix("/ai 帮我查下回他", "/ai"), {
      matched: true,
      prefix: "/ai",
      instruction: "帮我查下回他",
    });

    assert.deepEqual(matchSelfCommandPrefix("/AI：看下这个接口", "/ai"), {
      matched: true,
      prefix: "/ai",
      instruction: "看下这个接口",
    });

    assert.deepEqual(matchSelfCommandPrefix("[富文本] /ai", "/ai"), {
      matched: true,
      prefix: "/ai",
      instruction: "",
    });

    // ASCII word boundary: /ai must not trigger on /airdrop or /ai-test
    assert.deepEqual(matchSelfCommandPrefix("/airdrop 123", "/ai"), { matched: false });
    assert.deepEqual(matchSelfCommandPrefix("/ai-test 123", "/ai"), { matched: false });

    // Non-ASCII prefix can attach directly without space
    assert.deepEqual(matchSelfCommandPrefix("帮我查下这个报错", "/ai, !bot, 帮我"), {
      matched: true,
      prefix: "帮我",
      instruction: "查下这个报错",
    });

    // Longest prefix wins
    assert.deepEqual(matchSelfCommandPrefix("/ai 查一下", "/a, /ai"), {
      matched: true,
      prefix: "/ai",
      instruction: "查一下",
    });

    // Empty config disables self-command
    assert.deepEqual(matchSelfCommandPrefix("/ai 查一下", "   "), { matched: false });
  });

  it("reads quoted message by msg_id from sqlite db", () => {
    const dir = makeTempDir("lark-self-cmd-db-");
    const dbPath = path.join(dir, "messages.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT,
        chat_id TEXT,
        sender_id TEXT,
        sender_name TEXT,
        direction TEXT,
        content TEXT,
        create_time INTEGER,
        anchor TEXT
      );
    `);
    db.prepare(
      "INSERT INTO messages (msg_id, chat_id, sender_id, sender_name, direction, content, create_time, anchor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("m_quoted_1", "g_100", "u_alice", "张三", "in", "这个线上接口什么时候发？", 1700000000, "");
    db.close();

    const found = readMessageById(dbPath, "m_quoted_1");
    assert.deepEqual(found, {
      msgId: "m_quoted_1",
      senderId: "u_alice",
      senderName: "张三",
      direction: "in",
      content: "这个线上接口什么时候发？",
      createTime: 1700000000,
      anchor: "",
    });

    assert.equal(readMessageById(dbPath, "m_missing"), null);
    assert.equal(readMessageById(path.join(dir, "nope.db"), "m_quoted_1"), null);
  });

  it("builds self-command prompt targeting quoted message or falling back from quote mode", () => {
    const ownerCmdMsg: RawLarkMessage = {
      id: 42,
      msgId: "m_owner_cmd",
      chatId: "g_100",
      chatName: "研发交流群",
      chatType: "group",
      chatTypeNum: 2,
      scope: "group",
      anchor: "",
      rootId: "",
      parentId: "m_quoted_1",
      senderId: "u_me",
      senderName: "张明",
      msgType: 4,
      msgTypeName: "TEXT",
      content: "/ai 查一下发布单然后回他",
      contentData: "",
      createTime: 1700000060,
      direction: "out",
      position: 10,
      atMe: false,
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    };

    const withQuote = buildSelfCommandPrompt(
      ownerCmdMsg,
      { prefix: "/ai", instruction: "查一下发布单然后回他", quotedMsgId: "m_quoted_1" },
      "direct",
      null,
      {
        msgId: "m_quoted_1",
        senderId: "u_alice",
        senderName: "张三",
        direction: "in",
        content: "这个线上接口什么时候发？",
        createTime: 1700000000,
        anchor: "",
      },
    );
    assert.match(withQuote, /<owner_command prefix="\/ai" msg_id="m_owner_cmd">/);
    assert.match(withQuote, /查一下发布单然后回他/);
    assert.match(withQuote, /<quoted_message msg_id="m_quoted_1">/);
    assert.match(withQuote, /这个线上接口什么时候发？/);
    assert.match(withQuote, /`latestMsgId`: `m_quoted_1`/);
    assert.match(withQuote, /`replyMode`: `quote`/);

    const withoutQuote = buildSelfCommandPrompt(
      { ...ownerCmdMsg, parentId: "" },
      { prefix: "/ai", instruction: "", quotedMsgId: "" },
      "quote",
      null,
      null,
    );
    assert.match(withoutQuote, /请结合该会话最近几条聊天记录/);
    assert.match(withoutQuote, /`replyMode`: `direct`/);
  });

  it("never misclassifies owner-initiated peer DM with blank chatName as self-chat", () => {
    const peerMsg = {
      chatId: "1000000000000000001",
      chatType: "p2p" as const,
      chatName: "",
      msgId: "m_peer_out",
      position: 12,
    };

    // Exact regression scenario: blank chatName + no local peer history yet + resolved selfChatId
    assert.equal(
      isStrictSelfChatMessage({
        msg: peerMsg,
        isOwn: true,
        agentSentIds: new Set(),
        nonSelfChats: new Set(),
        myNames: new Set(["张明"]),
        knownSelfChatId: "1000000000000000002",
      }),
      false,
    );

    // Offline / unresolved selfChatId with blank chatName or empty myNames must still be false
    assert.equal(
      isStrictSelfChatMessage({
        msg: peerMsg,
        isOwn: true,
        agentSentIds: new Set(),
        nonSelfChats: new Set(),
        myNames: new Set(),
        knownSelfChatId: null,
      }),
      false,
    );
    assert.equal(
      isStrictSelfChatMessage({
        msg: { ...peerMsg, chatName: "系统消息" },
        isOwn: true,
        agentSentIds: new Set(),
        nonSelfChats: new Set(),
        myNames: new Set(["张明"]),
        knownSelfChatId: null,
      }),
      false,
    );

    // Known selfChatId even guards against a colleague who shares the exact same display name
    assert.equal(
      isStrictSelfChatMessage({
        msg: { ...peerMsg, chatName: "张明" },
        isOwn: true,
        agentSentIds: new Set(),
        nonSelfChats: new Set(),
        myNames: new Set(["张明"]),
        knownSelfChatId: "1000000000000000002",
      }),
      false,
    );

    // True self-chat matches reliably by resolved selfChatId even when chatName is blank
    assert.equal(
      isStrictSelfChatMessage({
        msg: { ...peerMsg, chatId: "1000000000000000002", chatName: "" },
        isOwn: true,
        agentSentIds: new Set(),
        nonSelfChats: new Set(),
        myNames: new Set(),
        knownSelfChatId: "1000000000000000002",
      }),
      true,
    );

    // Anti-echo: agent-sent messages in self-chat are rejected
    assert.equal(
      isStrictSelfChatMessage({
        msg: { ...peerMsg, chatId: "1000000000000000002" },
        isOwn: true,
        agentSentIds: new Set(["m_peer_out"]),
        nonSelfChats: new Set(),
        myNames: new Set(["张明"]),
        knownSelfChatId: "1000000000000000002",
      }),
      false,
    );

    // Offline fallback matches only explicit non-empty owner name
    assert.equal(
      isStrictSelfChatMessage({
        msg: { ...peerMsg, chatId: "1000000000000000002", chatName: "张明" },
        isOwn: true,
        agentSentIds: new Set(),
        nonSelfChats: new Set(),
        myNames: new Set(["张明"]),
        knownSelfChatId: null,
      }),
      true,
    );
  });

  it("tracks deterministic /ai start (OnIt) and finish (DONE) reactions idempotently", async () => {
    const events: string[] = [];
    const tracker = new SelfCommandReactionTracker({
      addReaction: async (_paths, _region, msgId, reaction) => {
        events.push(`add:${msgId}:${reaction}`);
        return { ok: true, output: "OK" };
      },
      removeReaction: async (_paths, _region, msgId, reaction) => {
        events.push(`remove:${msgId}:${reaction}`);
        return { ok: true, output: "OK" };
      },
    });
    const paths = resolvePaths(larkInboxSettings.schema.parse({}));

    await tracker.markProcessing({
      msgId: "cmd_msg_1",
      groupKey: "chat_1::",
      paths,
      region: "feishu",
    });
    tracker.attachAgent("cmd_msg_1", "agent_1");
    assert.equal(tracker.hasActive("cmd_msg_1"), true);

    // Finish by msgId (e.g. from lark_upsert_draft), then duplicate finish by agentId (from agent.turn.after)
    const first = await tracker.markDoneByMsgId("cmd_msg_1", paths, "feishu");
    const second = await tracker.markDoneByAgentId("agent_1", paths, "feishu");
    assert.equal(first, true);
    assert.equal(second, false);
    assert.equal(tracker.hasActive("cmd_msg_1"), false);
    assert.deepEqual(events, [
      `add:cmd_msg_1:${SELF_COMMAND_PROCESSING_REACTION}`,
      `remove:cmd_msg_1:${SELF_COMMAND_PROCESSING_REACTION}`,
      `add:cmd_msg_1:${SELF_COMMAND_DONE_REACTION}`,
    ]);

    // Dispatch failure clears OnIt without adding DONE
    events.length = 0;
    await tracker.markProcessing({
      msgId: "cmd_msg_2",
      groupKey: "chat_2::",
      paths,
      region: "feishu",
    });
    await tracker.clearOnFailure("cmd_msg_2", paths, "feishu");
    assert.deepEqual(events, [
      `add:cmd_msg_2:${SELF_COMMAND_PROCESSING_REACTION}`,
      `remove:cmd_msg_2:${SELF_COMMAND_PROCESSING_REACTION}`,
    ]);
  });
});
