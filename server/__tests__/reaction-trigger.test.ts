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
  it("matches configured emoji codes case-insensitively and supports Chinese alias [在做了]", () => {
    assert.equal(matchReactionTriggerEmoji("OnIt", "OnIt"), true);
    assert.equal(matchReactionTriggerEmoji("onit", "OnIt"), true);
    assert.equal(matchReactionTriggerEmoji("OnIt", "在做了"), true);
    assert.equal(matchReactionTriggerEmoji("OnIt", "[在做了], Thinking"), true);
    assert.equal(matchReactionTriggerEmoji("Thinking", "OnIt, Thinking"), true);
    assert.equal(matchReactionTriggerEmoji("OK", "OnIt"), false);
  });

  it("switches user-added trigger emoji to DONE on completion without re-adding trigger emoji", async () => {
    const dir = createTempDir();
    const settings = larkInboxSettings.schema.parse({ larkxHome: dir });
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

    // Reaction trigger: user already added OnIt, so skipAddProcessingReaction=true
    await tracker.markProcessing({
      msgId: "msg_target_1",
      groupKey: "chat_1::root",
      agentId: "agent_1",
      paths,
      region: "feishu",
      processingReaction: "OnIt",
      doneReaction: "DONE",
      skipAddProcessingReaction: true,
    });
    assert.equal(calls.length, 0);
    assert.equal(tracker.hasActive("msg_target_1"), true);

    await tracker.markDoneByMsgId("msg_target_1", paths, "feishu");
    assert.deepEqual(calls, [
      { op: "remove", msgId: "msg_target_1", emoji: "OnIt" },
      { op: "add", msgId: "msg_target_1", emoji: "DONE" },
    ]);
    assert.equal(tracker.isPluginAddedReaction("msg_target_1", "DONE"), true);
  });

  it("triggers AI reply when owner reacts with configured emoji to any message (including older ones) and ignores non-owner/cancelled/plugin-added reactions", async () => {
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
    // Insert an older message (1 hour ago) in a non-whitelisted group without @me
    db.prepare(
      `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, scope, anchor, sender_id, sender_name, content, position, create_time, direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", "chat_any_grp", "测试群", 2, "chat", "", "peer_1", "李四", "这个线上报错帮看下", 10, nowSec - 3600, "in");
    // Insert a historical reaction before cursor initialization (should be skipped)
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OnIt", 0, (nowSec - 10) * 1e9, nowSec - 10);

    const settings = larkInboxSettings.schema.parse({
      larkxHome: dir,
      reactionTriggerEnabled: true,
      reactionTriggerEmojis: "OnIt",
      reactionTriggerDoneEmoji: "DONE",
      triggerGroupAtOnly: true,
      debounceSeconds: 0,
    });

    const dispatched: Array<{ batch: RecentBatchContext; prompt: string }> = [];
    let lastBatch: RecentBatchContext | null = null;
    const pluginIgnored = new Set<string>(["msg_plugin_added::OnIt"]);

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
    // 1. Different user adds OnIt
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", "peer_1", "OnIt", 0, nowSec * 1e9, nowSec);
    // 2. Owner cancels OnIt
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OnIt", 1, nowSec * 1e9, nowSec);
    // 3. Owner adds non-configured emoji OK
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OK", 0, nowSec * 1e9, nowSec);
    // 4. Plugin-added echo
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_plugin_added", ownerUid, "OnIt", 0, nowSec * 1e9, nowSec);

    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 0);

    // Now owner adds OnIt to the 1-hour-old group message -> MUST trigger!
    db.prepare(
      `INSERT INTO reaction_events (msg_id, user_id, reaction_type, is_cancelled, update_time_ns, create_time)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_old_1", ownerUid, "OnIt", 0, (nowSec + 1) * 1e9, nowSec + 1);

    await bridge.pollOnce(true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].batch.isSelfCommand, true);
    assert.equal(dispatched[0].batch.selfCommandMsgId, "msg_old_1");
    assert.equal(dispatched[0].batch.selfCommandTriggerReaction, "OnIt");
    assert.equal(dispatched[0].batch.latestMsgId, "msg_old_1");
    assert.equal(dispatched[0].batch.recommendedReplyMode, "quote");
    assert.match(dispatched[0].prompt, /约定表情 `OnIt`/);
    assert.match(dispatched[0].prompt, /这个线上报错帮看下/);

    db.close();
  });
});
