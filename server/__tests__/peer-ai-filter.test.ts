import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  AI_REPLY_WATERMARK,
  DEFAULT_PEER_AI_SIGNATURE_KEYWORDS,
  larkInboxSettings,
} from "../../shared/contracts";
import {
  analyzePureAiExchange,
  buildPeerAiLoopNoticeText,
  countConsecutivePureAiRounds,
  detectPeerAiAssistantMessage,
  LarkMessageBridge,
  type TimelineMessageForAiLoop,
} from "../bridge";
import { appendAiReplyWatermark } from "../lark-cli";
import { resolvePaths } from "../paths";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-lark-peer-ai-"));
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
      chat_type INTEGER DEFAULT 1,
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
      chat_type INTEGER DEFAULT 1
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

describe("peer AI assistant loop prevention (watermark + signature filter + 3-round cap)", () => {
  it("enables ignorePeerAiReplies with default max 3 rounds and signature keywords", () => {
    const parsed = larkInboxSettings.schema.parse({});
    assert.equal(parsed.ignorePeerAiReplies, true);
    assert.equal(parsed.peerAiMaxRounds, 3);
    assert.equal(parsed.peerAiSignatureKeywords, DEFAULT_PEER_AI_SIGNATURE_KEYWORDS);
  });

  it("appends zero-width watermark idempotently and survives trim()", () => {
    const marked = appendAiReplyWatermark("好的我看看");
    assert.ok(marked.endsWith(AI_REPLY_WATERMARK));
    assert.equal(marked.trim(), marked);
    // Idempotent: does not double-append
    assert.equal(appendAiReplyWatermark(marked), marked);
  });

  it("detects invisible zero-width watermark even without any visible signature or keywords", () => {
    const endMarked = detectPeerAiAssistantMessage(appendAiReplyWatermark("没问题"), "");
    assert.equal(endMarked.matched, true);
    assert.equal(endMarked.reason, "watermark");

    const startMarked = detectPeerAiAssistantMessage(`${AI_REPLY_WATERMARK}没问题`, "");
    assert.equal(startMarked.matched, true);
    assert.equal(startMarked.reason, "watermark");
  });

  it("detects common and custom peer AI signatures in header/footer/tail positions", () => {
    const kws = DEFAULT_PEER_AI_SIGNATURE_KEYWORDS;

    assert.equal(
      detectPeerAiAssistantMessage("好的没问题\n\n———   来自 Ai 分身", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("收到，我去确认下\n— 由 姚路行 助手自动回复", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("收到\n由 姚路行 助手自动回复", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("好的 — 由 AI 助手自动回复", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("[AI自动回复] 我现在在开会", kws).matched,
      true,
    );
    assert.equal(
      detectPeerAiAssistantMessage("我现在在开会（AI分身）", kws).matched,
      true,
    );

    // Custom keyword configured by user
    assert.equal(
      detectPeerAiAssistantMessage("好的\n— 某某小秘书", "某某小秘书").matched,
      true,
    );
  });

  it("does not false-positive on normal human messages talking about AI assistants", () => {
    const kws = DEFAULT_PEER_AI_SIGNATURE_KEYWORDS;

    assert.equal(
      detectPeerAiAssistantMessage("咱们这个 AI 自动回复怎么配呀？", kws).matched,
      false,
    );
    assert.equal(
      detectPeerAiAssistantMessage("刚不好意思我这AI分身抽风了哈哈", kws).matched,
      false,
    );
    assert.equal(
      detectPeerAiAssistantMessage("刚才试了下\n我的 AI 分身为什么没触发？", kws).matched,
      false,
    );
    assert.equal(
      detectPeerAiAssistantMessage("这个需求由 AI 审核还是人工审核？", kws).matched,
      false,
    );
  });

  it("counts consecutive pure-AI rounds accurately and resets on any human reply", () => {
    const kws = DEFAULT_PEER_AI_SIGNATURE_KEYWORDS;
    const opts = {
      myUserId: "me_1",
      peerAiSignatureKeywords: kws,
      ownAiSignatures: ["— AI代答", "— AI代发"],
    };

    const peerAi = (id: string, text: string): TimelineMessageForAiLoop => ({
      msgId: id,
      senderId: "peer_1",
      direction: "in",
      content: `${text}\n\n— AI代发`,
    });
    const ourAi = (id: string, text: string): TimelineMessageForAiLoop => ({
      msgId: id,
      senderId: "me_1",
      direction: "out",
      content: appendAiReplyWatermark(`${text}\n\n— AI代答`),
    });
    const peerHuman = (id: string, text: string): TimelineMessageForAiLoop => ({
      msgId: id,
      senderId: "peer_1",
      direction: "in",
      content: text,
    });
    const ourHuman = (id: string, text: string): TimelineMessageForAiLoop => ({
      msgId: id,
      senderId: "me_1",
      direction: "out",
      content: text,
    });

    // 1. First peer AI message (manually triggered by peer) -> 0 completed rounds
    assert.equal(
      countConsecutivePureAiRounds([peerAi("m1", "帮我查下部署状态")], {
        ...opts,
        excludeMsgIds: ["m1"],
      }),
      0,
    );

    // 2. 1, 2, 3 completed pure-AI rounds (including multi-message bursts collapsed to 1 turn)
    const threeRounds: TimelineMessageForAiLoop[] = [
      peerAi("m1a", "帮我查下部署状态"),
      peerAi("m1b", "顺便看下日志"),
      ourAi("r1", "部署已完成"),
      peerAi("m2", "那测试环境呢"),
      ourAi("r2a", "测试环境也好了"),
      ourAi("r2b", "地址发你"),
      peerAi("m3", "好的收到，还需要别的吗"),
      ourAi("r3", "暂时不需要了"),
      peerAi("m4", "好的有需要随时说"),
    ];
    assert.equal(
      countConsecutivePureAiRounds(threeRounds.slice(0, 4), { ...opts, excludeMsgIds: ["m2"] }),
      1,
    );
    assert.equal(
      countConsecutivePureAiRounds(threeRounds.slice(0, 7), { ...opts, excludeMsgIds: ["m3"] }),
      2,
    );
    assert.equal(
      countConsecutivePureAiRounds(threeRounds, { ...opts, excludeMsgIds: ["m4"] }),
      3,
    );

    // 3. Owner manual reply (or inbox human-confirmed send without watermark) resets the counter to 0
    assert.equal(
      countConsecutivePureAiRounds(
        [...threeRounds.slice(0, 8), ourHuman("h1", "我真人来接管一下"), peerAi("m4", "好的收到")],
        { ...opts, excludeMsgIds: ["m4"] },
      ),
      0,
    );

    // 4. Peer human reply in between also resets the counter
    assert.equal(
      countConsecutivePureAiRounds(
        [
          ...threeRounds.slice(0, 8),
          peerHuman("ph1", "刚才是我真人回的，接下来再让我 AI 问个问题"),
          ourAi("r4", "好的没问题"),
          peerAi("m5", "那再查下另一个单子"),
        ],
        { ...opts, excludeMsgIds: ["m5"] },
      ),
      1,
    );

    // 5. Loop notice sent by us counts as AI (does NOT reset rounds) and sets alreadySentLoopNotice=true
    const noticeMsg: TimelineMessageForAiLoop = {
      msgId: "our_loop_notice_1",
      senderId: "me_1",
      direction: "out",
      content: appendAiReplyWatermark(buildPeerAiLoopNoticeText(3, 3)),
    };
    const afterNotice = analyzePureAiExchange(
      [...threeRounds, noticeMsg, peerAi("m5", "收到，好的")],
      { ...opts, excludeMsgIds: ["m5"] },
    );
    assert.equal(afterNotice.alreadySentLoopNotice, true);
    assert.ok(afterNotice.consecutiveRounds >= 3);

    // 6. After a human reply, alreadySentLoopNotice resets back to false
    const afterHumanReset = analyzePureAiExchange(
      [...threeRounds, noticeMsg, ourHuman("h2", "我真人来接管"), peerAi("m6", "好的")],
      { ...opts, excludeMsgIds: ["m6"] },
    );
    assert.equal(afterHumanReset.alreadySentLoopNotice, false);
    assert.equal(afterHumanReset.consecutiveRounds, 0);
  });

  it("allows up to 3 consecutive pure-AI rounds in bridge, pauses on 4th for human review, and resets after human reply", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      debounceSeconds: 0,
      maxWaitSeconds: 0,
      dmMode: "all_auto",
      ignorePeerAiReplies: true,
      peerAiMaxRounds: 3,
      includeBots: true,
    });
    const paths = resolvePaths(settings);
    writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({ user_id: "me_1", name: "我", cookies: { session: "ok" } }),
      "utf8",
    );
    const db = setupTestDb(paths.dbPath);
    const now = Math.floor(Date.now() / 1000);

    const insertMsg = (row: {
      msgId: string;
      senderId: string;
      senderName: string;
      direction: "in" | "out";
      content: string;
      createTime: number;
      agentSent?: boolean;
    }) => {
      db.prepare(
        `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, sender_id, sender_name, content, position, create_time, direction)
         VALUES (?, 'dm_1', '同事甲', 1, ?, ?, ?, 1, ?, ?)`,
      ).run(row.msgId, row.senderId, row.senderName, row.content, row.createTime, row.direction);
      if (row.agentSent) {
        db.prepare(`INSERT INTO agent_sent (msg_id, chat_id) VALUES (?, 'dm_1')`).run(row.msgId);
      }
    };

    // Seed initial row so bridge initializes cursor here
    insertMsg({
      msgId: "seed_0",
      senderId: "peer_1",
      senderName: "同事甲",
      direction: "in",
      content: "早安",
      createTime: now - 100,
    });

    const dispatched: string[] = [];
    const loopAlerts: Array<{
      consecutiveRounds: number;
      maxRounds: number;
      alreadySentLoopNotice: boolean;
      noticeText: string;
      latestMsgId: string;
    }> = [];

    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      onPeerAiLoopDetected: ({
        batch,
        consecutiveRounds,
        maxRounds,
        alreadySentLoopNotice,
        noticeText,
      }) => {
        loopAlerts.push({
          consecutiveRounds,
          maxRounds,
          alreadySentLoopNotice,
          noticeText,
          latestMsgId: batch.latestMsgId,
        });
      },
      dispatchToChat: async ({ prompt }) => {
        dispatched.push(prompt);
        return { ok: true, agentId: "agent_dm_1", output: "ok" };
      },
      onStatusChange: () => {},
    });

    // Initialize cursor at seed_0
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 0);
    assert.equal(loopAlerts.length, 0);

    // Round 1: peer AI -> allowed -> our AI replies
    insertMsg({
      msgId: "peer_ai_1",
      senderId: "peer_1",
      senderName: "同事甲",
      direction: "in",
      content: "帮我看下接口\n\n— AI代发",
      createTime: now - 30,
    });
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 1);
    assert.equal(loopAlerts.length, 0);
    insertMsg({
      msgId: "our_ai_1",
      senderId: "me_1",
      senderName: "我",
      direction: "out",
      content: appendAiReplyWatermark("接口正常\n\n— AI代答"),
      createTime: now - 25,
      agentSent: true,
    });

    // Round 2: peer AI -> allowed -> our AI replies
    insertMsg({
      msgId: "peer_ai_2",
      senderId: "peer_1",
      senderName: "同事甲",
      direction: "in",
      content: "那数据库呢\n\n— AI代答",
      createTime: now - 20,
    });
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 2);
    assert.equal(loopAlerts.length, 0);
    insertMsg({
      msgId: "our_ai_2",
      senderId: "me_1",
      senderName: "我",
      direction: "out",
      content: appendAiReplyWatermark("数据库也正常\n\n— AI代答"),
      createTime: now - 15,
      agentSent: true,
    });

    // Round 3: peer AI -> allowed -> our AI replies
    insertMsg({
      msgId: "peer_ai_3",
      senderId: "peer_1",
      senderName: "同事甲",
      direction: "in",
      content: "好的收到，还有别的吗\n\n— AI代答",
      createTime: now - 10,
    });
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 3);
    assert.equal(loopAlerts.length, 0);
    insertMsg({
      msgId: "our_ai_3",
      senderId: "me_1",
      senderName: "我",
      direction: "out",
      content: appendAiReplyWatermark("没有了，有需要再找我\n\n— AI代答"),
      createTime: now - 5,
      agentSent: true,
    });

    // Round 4: peer AI arrives after 3 consecutive pure-AI rounds -> paused & triggers human intervention alert
    insertMsg({
      msgId: "peer_ai_4",
      senderId: "peer_1",
      senderName: "同事甲",
      direction: "in",
      content: "好的谢谢！\n\n— AI代答",
      createTime: now - 4,
    });
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 3, "4th pure-AI turn must NOT auto-dispatch");
    assert.equal(loopAlerts.length, 1);
    assert.equal(loopAlerts[0]?.consecutiveRounds, 3);
    assert.equal(loopAlerts[0]?.maxRounds, 3);
    assert.equal(loopAlerts[0]?.alreadySentLoopNotice, false);
    assert.equal(loopAlerts[0]?.latestMsgId, "peer_ai_4");
    assert.match(loopAlerts[0]?.noticeText ?? "", /人工介入/);

    // Simulate our chat notice sent to the peer (with AI watermark), then peer AI replies a 5th time
    insertMsg({
      msgId: "our_loop_notice_1",
      senderId: "me_1",
      senderName: "我",
      direction: "out",
      content: appendAiReplyWatermark(loopAlerts[0]!.noticeText),
      createTime: now - 3,
      agentSent: true,
    });
    insertMsg({
      msgId: "peer_ai_5_after_notice",
      senderId: "peer_1",
      senderName: "同事甲",
      direction: "in",
      content: "收到，已暂停\n\n— AI代答",
      createTime: now - 2,
    });
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 3, "5th pure-AI turn after notice must still NOT auto-dispatch");
    assert.equal(loopAlerts.length, 2);
    assert.equal(
      loopAlerts[1]?.alreadySentLoopNotice,
      true,
      "must NOT send a duplicate chat notice to peer once already sent",
    );

    // Human replies in between -> resets the 3-round limit!
    insertMsg({
      msgId: "human_reset_1",
      senderId: "me_1",
      senderName: "我",
      direction: "out",
      content: "没事，我真人看过了",
      createTime: now - 1,
    });
    insertMsg({
      msgId: "peer_ai_6",
      senderId: "peer_1",
      senderName: "同事甲",
      direction: "in",
      content: "再帮查一下另一个环境\n\n— AI代发",
      createTime: now,
    });
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 4, "peer AI message after human reply must be allowed again");
    assert.equal(loopAlerts.length, 2);

    db.close();
  });
});
