import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import {
  LarkMessageBridge,
  matchReactionTriggerEmoji,
  type RecentBatchContext,
} from "../bridge";
import { resolvePaths } from "../paths";
import { SelfCommandReactionTracker } from "../self-command-reaction";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-lark-react-trigger-"));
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

describe("reaction-triggered AI reply", () => {
  it("matches configured emoji codes case-insensitively and supports Chinese aliases [稍等]/[在做了]", () => {
    assert.equal(matchReactionTriggerEmoji("OneSecond", "OneSecond"), true);
    assert.equal(matchReactionTriggerEmoji("onesecond", "OneSecond"), true);
    assert.equal(matchReactionTriggerEmoji("OneSecond", "稍等"), true);
    assert.equal(matchReactionTriggerEmoji("OneSecond", "[稍等], Thinking"), true);
    assert.equal(matchReactionTriggerEmoji("OnIt", "在做了"), true);
    assert.equal(matchReactionTriggerEmoji("Thinking", "OneSecond, Thinking"), true);
    assert.equal(matchReactionTriggerEmoji("OK", "OneSecond"), false);
  });

  it("transitions reaction: user [稍等](OneSecond) -> AI [在做了](OnIt) -> AI [DONE]", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({ larkxHome: dir });
    assert.equal(settings.reactionTriggerEmojis, "OneSecond");
    const paths = resolvePaths(settings);

    const calls: Array<{ op: "add" | "remove"; msgId: string; emoji: string }> = [];
    const tracker = new SelfCommandReactionTracker({
      addReaction: async (_p, _r, msgId, emoji) => {
        calls.push({ op: "add", msgId, emoji: emoji ?? "OK" });
        return { ok: true, output: "OK" };
      },
      removeReaction: async (_p, _r, msgId, emoji) => {
        calls.push({ op: "remove", msgId, emoji });
        return { ok: true, output: "OK" };
      },
    });

    // 1. User reacted with OneSecond ([稍等]) -> AI removes OneSecond and adds OnIt ([在做了])
    await tracker.markProcessing({
      msgId: "msg_target_1",
      groupKey: "chat_1::root",
      agentId: "agent_1",
      paths,
      region: "feishu",
      triggerReaction: "OneSecond",
      doneReaction: "DONE",
    });
    assert.deepEqual(calls, [
      { op: "remove", msgId: "msg_target_1", emoji: "OneSecond" },
      { op: "add", msgId: "msg_target_1", emoji: "OnIt" },
    ]);
    assert.equal(tracker.hasActive("msg_target_1"), true);
    assert.equal(tracker.isPluginAddedReaction("msg_target_1", "OnIt"), true);

    // 2. AI finishes reply -> removes OnIt and adds DONE
    await tracker.markDoneByMsgId("msg_target_1", paths, "feishu");
    assert.deepEqual(calls, [
      { op: "remove", msgId: "msg_target_1", emoji: "OneSecond" },
      { op: "add", msgId: "msg_target_1", emoji: "OnIt" },
      { op: "remove", msgId: "msg_target_1", emoji: "OnIt" },
      { op: "add", msgId: "msg_target_1", emoji: "DONE" },
    ]);
    assert.equal(tracker.isPluginAddedReaction("msg_target_1", "DONE"), true);
  });

  it("triggers AI reply with before/after surrounding context when owner reacts with [稍等](OneSecond)", async () => {
    const dir = createTempDir();
    const nowSec = Math.floor(Date.now() / 1000);
    const ownerUid = "6908543106031845378";

    writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({ user_id: ownerUid, name: "张明", cookies: { session: "ok" } }),
      "utf8",
    );

    const dbPath = path.join(dir, "messages.db");
    const db = setupTestDb(dbPath);
    const insertMsg = db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Insert surrounding messages (before & after the 1-hour-old target message)
    insertMsg.run("msg_before_1", "chat_any_grp", "测试群", 2, "chat", "", "peer_1", "李四", "刚发布了新版", 9, nowSec - 3610, "in");
    insertMsg.run("msg_old_1", "chat_any_grp", "测试群", 2, "chat", "", "peer_1", "李四", "这个线上报错帮看下", 10, nowSec - 3600, "in");
    insertMsg.run("msg_after_1", "chat_any_grp", "测试群", 2, "chat", "", "peer_2", "王五", "补充一下，报错只在灰度泳道出现", 11, nowSec - 3590, "in");

    // Insert a historical reaction before cursor initialization (should be skipped)
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OneSecond", 0, (nowSec - 10) * 1e9, nowSec - 10);

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      reactionTriggerEnabled: true,
      reactionTriggerEmojis: "OneSecond",
      reactionTriggerDoneEmoji: "DONE",
      triggerGroupAtOnly: true,
      debounceSeconds: 0,
    });

    const dispatched: Array<{ batch: RecentBatchContext; prompt: string }> = [];
    let lastBatch: RecentBatchContext | null = null;
    const pluginIgnored = new Set<string>(["msg_plugin_added::OneSecond"]);

    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      shouldIgnoreReactionTrigger: (msgId, reactionType) =>
        pluginIgnored.has(`${msgId}::${reactionType}`),
      onDispatchStart: (batch) => {
        lastBatch = batch;
        return "draft_1";
      },
      dispatchToChat: async ({ prompt }) => {
        if (lastBatch) dispatched.push({ batch: lastBatch, prompt });
        return { ok: true, agentId: "agent_1", output: "ok" };
      },
      onStatusChange: () => {},
    });

    // First poll initializes cursor (skips historical message & historical reaction)
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 0);

    // Insert reactions that should NOT trigger:
    // 1. Different user adds OneSecond
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", "peer_1", "OneSecond", 0, nowSec * 1e9, nowSec);
    // 2. Owner cancels OneSecond
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OneSecond", 1, nowSec * 1e9, nowSec);
    // 3. Owner adds non-configured emoji OK
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OK", 0, nowSec * 1e9, nowSec);
    // 4. Plugin-added echo
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_plugin_added", ownerUid, "OneSecond", 0, nowSec * 1e9, nowSec);

    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 0);

    // Now owner adds OneSecond ([稍等]) to the 1-hour-old group message -> MUST trigger with surrounding context!
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OneSecond", 0, (nowSec + 1) * 1e9, nowSec + 1);

    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].batch.isSelfCommand, true);
    assert.equal(dispatched[0].batch.selfCommandMsgId, "msg_old_1");
    assert.equal(dispatched[0].batch.selfCommandTriggerReaction, "OneSecond");
    assert.equal(dispatched[0].batch.latestMsgId, "msg_old_1");
    assert.equal(dispatched[0].batch.recommendedReplyMode, "quote");
    assert.match(dispatched[0].prompt, /约定表情 `OneSecond`/);
    assert.match(dispatched[0].prompt, /这个线上报错帮看下/);
    // Surrounding before & after messages are directly inlined into prompt!
    assert.match(dispatched[0].prompt, /<surrounding_context before="1" after="1">/);
    assert.match(dispatched[0].prompt, /刚发布了新版/);
    assert.match(dispatched[0].prompt, /报错只在灰度泳道出现/);

    db.close();
  });

  it("dedupes normal message trigger when owner reacts to a just-sent message in the same poll window", async () => {
    const dir = createTempDir();
    const nowSec = Math.floor(Date.now() / 1000);
    const ownerUid = "6908543106031845378";

    writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({ user_id: ownerUid, name: "张明", cookies: { session: "ok" } }),
      "utf8",
    );

    const dbPath = path.join(dir, "messages.db");
    const db = setupTestDb(dbPath);
    const insertMsg = db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertMsg.run("msg_init", "chat_dm_1", "张三", 1, "chat", "", "peer_1", "张三", "hello", 1, nowSec - 60, "in");

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      reactionTriggerEnabled: true,
      reactionTriggerEmojis: "OneSecond",
      debounceSeconds: 10,
    });

    const dispatched: RecentBatchContext[] = [];
    let lastBatch: RecentBatchContext | null = null;
    const bridge = new LarkMessageBridge({
      getSettings: () => settings,
      findPendingDraftId: () => null,
      onDispatchStart: (batch) => {
        lastBatch = batch;
        return "draft_1";
      },
      dispatchToChat: async () => {
        if (lastBatch) dispatched.push(lastBatch);
        return { ok: true, agentId: "agent_1", output: "ok" };
      },
      onStatusChange: () => {},
    });

    // Init cursor
    await bridge.pollOnce(false);
    assert.equal(dispatched.length, 0);

    // New DM message arrives -> enters 10s debounce buffer (not yet flushed)
    insertMsg.run("msg_race_1", "chat_dm_1", "张三", 1, "chat", "", "peer_1", "张三", "帮我看看这个", 2, nowSec, "in");
    await bridge.pollOnce(false);
    assert.equal(dispatched.length, 0);

    // Owner immediately reacts with OneSecond before 10s debounce expires
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_race_1", ownerUid, "OneSecond", 0, (nowSec + 1) * 1e9, nowSec + 1);
    await bridge.pollOnce(false);

    // Reaction trigger dispatches immediately AND strips msg_race_1 from the pending debounce group
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].isSelfCommand, true);
    assert.equal(dispatched[0].selfCommandMsgId, "msg_race_1");

    // Force-flushing later must NOT dispatch msg_race_1 a second time as a normal message
    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 1);

    db.close();
  });
});
