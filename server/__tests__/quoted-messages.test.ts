import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import {
  buildHandoffPrompt,
  buildInquiryReplyPrompt,
  type LarkMessageBridge,
} from "../bridge";
import type { OutboundInquiry } from "../inquiries";
import { resolvePaths } from "../paths";
import { buildPreRouterMessages } from "../pre-router";
import {
  readChatTimeline,
  readMessagesByIds,
  readRecentMessages,
  type QuotedMessageSummary,
  type RawLarkMessage,
} from "../sqlite-reader";
import { DraftStore } from "../store";
import { createLarkAgentTools, formatQuotedInlineTag } from "../tools";

const tempDirs: string[] = [];

function createTempDir(prefix = "lark-quoted-"): string {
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

function createDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      msg_id TEXT,
      chat_id TEXT,
      chat_name TEXT,
      chat_type INTEGER,
      scope TEXT,
      anchor TEXT,
      root_id TEXT,
      parent_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      msg_type INTEGER,
      msg_type_name TEXT,
      content TEXT,
      content_data TEXT,
      position INTEGER,
      create_time INTEGER,
      direction TEXT
    );
  `);
  return db;
}

describe("quoted message resolution across sqlite-reader, lark_read_messages, bridge prompts, and pre-router", () => {
  it("resolves local quoted messages in readRecentMessages, readChatTimeline, and lark_read_messages", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({ larkxHome: dir });
    const paths = resolvePaths(settings);
    const db = createDb(paths.dbPath);

    const insert = db.prepare(`
      INSERT INTO messages (
        msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id,
        sender_id, sender_name, msg_type, msg_type_name, content, content_data, position, create_time, direction
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run(
      "7722846982720490709",
      "7642612715944430778",
      "李丹",
      1,
      "chat",
      "",
      "",
      "",
      "u_lidan",
      "李丹",
      4,
      "TEXT",
      "从世界书进入 再进入活动 再点击新建世界书 可以直接返回上一个页面吗",
      "",
      1330,
      1798115433,
      "in",
    );
    insert.run(
      "7722871709660925214",
      "7642612715944430778",
      "李丹",
      1,
      "chat",
      "",
      "7722846982720490709",
      "7722846982720490709",
      "u_lidan",
      "李丹",
      4,
      "TEXT",
      "我说的是这个",
      "",
      1335,
      1798116000,
      "in",
    );
    db.close();

    const recent = readRecentMessages(paths.dbPath, "7642612715944430778", 20);
    assert.equal(recent.length, 2);
    assert.equal(recent[0].parentId, "");
    assert.equal(recent[0].quotedMessage, undefined);
    assert.equal(recent[1].parentId, "7722846982720490709");
    assert.equal(
      recent[1].quotedMessage?.content,
      "从世界书进入 再进入活动 再点击新建世界书 可以直接返回上一个页面吗",
    );

    const timeline = readChatTimeline(paths.dbPath, "7642612715944430778", { limit: 10 });
    assert.equal(timeline.messages[1].parentId, "7722846982720490709");
    assert.equal(
      timeline.messages[1].quotedMessage?.content,
      "从世界书进入 再进入活动 再点击新建世界书 可以直接返回上一个页面吗",
    );

    const store = new DraftStore(paths.statePath);
    const tools = createLarkAgentTools({
      server: {} as never,
      getSettings: () => settings,
      store,
      bridge: {} as LarkMessageBridge,
    });
    const readTool = tools.find((t) => t.name === "lark_read_messages")!;
    const res = await readTool.execute({ chatId: "7642612715944430778", limit: 20 }, {} as never);

    assert.match(
      res.text ?? "",
      /\[msg_id=7722871709660925214\] \[引用 msg_id=7722846982720490709 李丹: 「从世界书进入 再进入活动 再点击新建世界书 可以直接返回上一个页面吗」\] 李丹: 我说的是这个/,
    );
    const sc = res.structuredContent as {
      messages: Array<{
        msgId: string;
        parentId: string;
        quotedMessage?: { msgId: string; content: string; needsCardHydration?: boolean };
      }>;
    };
    assert.equal(sc.messages[1].parentId, "7722846982720490709");
    assert.equal(sc.messages[1].quotedMessage?.msgId, "7722846982720490709");
    assert.equal("needsCardHydration" in (sc.messages[1].quotedMessage ?? {}), false);
  });

  it("falls back to remote fetchMessagesByIds with caching when quoted parent is missing locally, and degrades gracefully on error", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({ larkxHome: dir });
    const paths = resolvePaths(settings);
    const db = createDb(paths.dbPath);

    db.prepare(`
      INSERT INTO messages (
        msg_id, chat_id, chat_name, chat_type, scope, anchor, root_id, parent_id,
        sender_id, sender_name, msg_type, msg_type_name, content, content_data, position, create_time, direction
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "7722900000000000002",
      "7642612715944430778",
      "李丹",
      1,
      "chat",
      "",
      "7722900000000000001",
      "7722900000000000001",
      "u_lidan",
      "李丹",
      4,
      "TEXT",
      "这个改好了吗",
      "",
      20,
      1798117000,
      "in",
    );
    db.close();

    const remoteCalls: string[][] = [];
    const store = new DraftStore(paths.statePath);
    const tools = createLarkAgentTools({
      server: {} as never,
      getSettings: () => settings,
      store,
      bridge: {} as LarkMessageBridge,
      fetchMessagesByIds: async (_paths, _region, ids) => {
        remoteCalls.push(ids);
        return new Map<string, QuotedMessageSummary>([
          [
            "7722900000000000001",
            {
              msgId: "7722900000000000001",
              senderId: "u_me",
              senderName: "我",
              direction: "out",
              content: "底部白底问题我今晚一起修掉",
              createTime: 1798100000,
              anchor: "",
            },
          ],
        ]);
      },
    });
    const readTool = tools.find((t) => t.name === "lark_read_messages")!;

    const res1 = await readTool.execute({ chatId: "7642612715944430778", limit: 10 }, {} as never);
    assert.deepEqual(remoteCalls, [["7722900000000000001"]]);
    assert.match(
      res1.text ?? "",
      /\[引用 msg_id=7722900000000000001 我: 「底部白底问题我今晚一起修掉」\] 李丹: 这个改好了吗/,
    );

    // Second call hits cache
    await readTool.execute({ chatId: "7642612715944430778", limit: 10 }, {} as never);
    assert.equal(remoteCalls.length, 1);

    // Offline fallback still surfaces parent msg_id
    const toolsOffline = createLarkAgentTools({
      server: {} as never,
      getSettings: () => settings,
      store,
      bridge: {} as LarkMessageBridge,
      fetchMessagesByIds: async () => {
        throw new Error("offline");
      },
    });
    const readOffline = toolsOffline.find((t) => t.name === "lark_read_messages")!;
    const resOffline = await readOffline.execute(
      { chatId: "7642612715944430778", limit: 10 },
      {} as never,
    );
    assert.match(resOffline.text ?? "", /\[引用 msg_id=7722900000000000001\] 李丹: 这个改好了吗/);
  });

  it("includes <quoted_message> in buildHandoffPrompt and buildInquiryReplyPrompt", () => {
    const incoming: RawLarkMessage = {
      id: 2,
      msgId: "7722871709660925214",
      chatId: "7642612715944430778",
      chatName: "李丹",
      chatTypeNum: 1,
      chatType: "p2p",
      scope: "chat",
      anchor: "",
      rootId: "7722846982720490709",
      parentId: "7722846982720490709",
      senderId: "u_lidan",
      senderName: "李丹",
      msgType: 4,
      msgTypeName: "TEXT",
      content: "我说的是这个",
      contentData: "",
      position: 1335,
      createTime: 1798116000,
      direction: "in",
      atMe: false,
      atMeDirect: false,
      atAll: false,
      mentionsOthers: false,
    };
    const quotedMap = new Map<string, QuotedMessageSummary>([
      [
        "7722846982720490709",
        {
          msgId: "7722846982720490709",
          senderId: "u_lidan",
          senderName: "李丹",
          direction: "in",
          content: "从世界书进入 再进入活动 再点击新建世界书 可以直接返回上一个页面吗",
          createTime: 1798115433,
          anchor: "",
        },
      ],
    ]);

    const handoff = buildHandoffPrompt(
      [incoming],
      "direct",
      null,
      undefined,
      undefined,
      undefined,
      null,
      quotedMap,
    );
    assert.match(handoff, /<quoted_message msg_id="7722846982720490709">/);
    assert.match(
      handoff,
      /从世界书进入 再进入活动 再点击新建世界书 可以直接返回上一个页面吗/,
    );

    const inquiry: OutboundInquiry = {
      id: "inq_1",
      originAgentId: "fg_1",
      chatId: "7642612715944430778",
      chatName: "李丹",
      chatType: "p2p",
      sentMsgId: "7722860000000000000",
      anchor: "",
      questionText: "底部白底我修好了你看看",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      replyCount: 0,
    };
    const inqPrompt = buildInquiryReplyPrompt(inquiry, [incoming], quotedMap);
    assert.match(inqPrompt, /<quoted_message msg_id="7722846982720490709">/);
    assert.match(inqPrompt, /可以直接返回上一个页面吗/);

    const unresolvedPrompt = buildHandoffPrompt([incoming], "direct", null);
    assert.match(unresolvedPrompt, /<quoted_message msg_id="7722846982720490709" unresolved="true"\/>/);
  });

  it("renders inline quote preview in pre-router recentTimeline and helper", () => {
    assert.equal(formatQuotedInlineTag("", undefined), "");
    assert.equal(formatQuotedInlineTag("m1", undefined), " [引用 msg_id=m1]");
    const msgs = buildPreRouterMessages({
      chatId: "7642612715944430778",
      chatName: "李丹",
      chatType: "p2p",
      anchor: "",
      followUpReason: null,
      incomingMessages: [
        {
          msgId: "m2",
          senderId: "u_lidan",
          senderName: "李丹",
          content: "我说的是这个",
          timestamp: 1798116000,
          atMe: false,
        },
      ],
      recentTimeline: [
        {
          msgId: "m2",
          parentId: "m1",
          quotedMessage: {
            msgId: "m1",
            senderName: "李丹",
            direction: "in",
            content: "从世界书进入 再进入活动 再点击新建世界书 可以直接返回上一个页面吗",
          },
          senderName: "李丹",
          direction: "in",
          content: "我说的是这个",
          createTime: 1798116000,
        },
      ],
      inflightDraft: null,
      candidates: [],
    });
    const userMsg = msgs.find((m) => m.role === "user")?.content ?? "";
    assert.match(userMsg, /\[引用 msgId=m1 李丹: 「从世界书进入 再进入活动/);
  });

  it("reads batch messages by IDs and returns empty map for missing db", () => {
    assert.equal(readMessagesByIds("/tmp/nonexistent-lark-quoted.db", ["123"]).size, 0);
  });
});
