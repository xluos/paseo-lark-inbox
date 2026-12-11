import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { upsertCachedSenders } from "../entity-labels";
import {
  downloadLarkMessageImages,
  extractInlineAtMentionNames,
  parseLarkOnlineSearchOutput,
  resolveInlineMentionsForSend,
  sendLarkReply,
} from "../lark-cli";
import { resolvePaths } from "../paths";
import {
  findP2pChatIdBySenderId,
  resolveLocalEntityLabels,
  resolveMentionUsersByNames,
  searchLocalChatsDetailed,
  searchLocalSenders,
} from "../sqlite-reader";

const tempDirs: string[] = [];

function createFixtureDb(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lark-entity-search-"));
  tempDirs.push(dir);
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

  db.prepare("INSERT INTO chats (chat_id, name, chat_type, updated_at) VALUES (?, ?, ?, ?)").run(
    "7194361805740015617",
    "",
    1,
    "2026-12-04 15:00:00",
  );
  db.prepare("INSERT INTO chats (chat_id, name, chat_type, updated_at) VALUES (?, ?, ?, ?)").run(
    "7702323406804421904",
    "IP夜间需求自动化专项",
    2,
    "2026-12-04 14:50:00",
  );

  const insertMsg = db.prepare(
    `INSERT INTO messages (msg_id, chat_id, chat_name, chat_type, sender_id, sender_name, msg_type, content, create_time, direction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertMsg.run(
    "m1",
    "7194361805740015617",
    "",
    1,
    "7194257409186103298",
    "汪睿麟",
    4,
    "看下接口",
    1700000100,
    "in",
  );
  insertMsg.run(
    "m2",
    "7702323406804421904",
    "IP夜间需求自动化专项",
    2,
    "7000000000000000002",
    "王伟",
    4,
    "代码推了",
    1700000200,
    "in",
  );
  // System message and self message should be excluded from senders list
  insertMsg.run(
    "m3",
    "7702323406804421904",
    "IP夜间需求自动化专项",
    2,
    "1",
    "系统消息",
    6,
    "[系统消息]",
    1700000300,
    "in",
  );
  insertMsg.run(
    "m4",
    "7194361805740015617",
    "",
    1,
    "999999",
    "张明",
    4,
    "好嘞",
    1700000400,
    "out",
  );

  db.close();
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("searchable whitelist entity lookup", () => {
  it("resolves blank p2p chat names from messages and filters by name or id", () => {
    const dbPath = createFixtureDb();

    const byName = searchLocalChatsDetailed(dbPath, "汪睿麟", { myUserId: "999999" });
    assert.equal(byName.length, 1);
    assert.equal(byName[0].chatId, "7194361805740015617");
    assert.equal(byName[0].name, "汪睿麟");
    assert.equal(byName[0].chatType, "p2p");

    const byGroup = searchLocalChatsDetailed(dbPath, "自动化", { myUserId: "999999" });
    assert.equal(byGroup.length, 1);
    assert.equal(byGroup[0].chatId, "7702323406804421904");
    assert.equal(byGroup[0].chatType, "group");

    const onlyGroups = searchLocalChatsDetailed(dbPath, "", {
      myUserId: "999999",
      chatTypeFilter: "group",
    });
    assert.equal(onlyGroups.length, 1);
    assert.equal(onlyGroups[0].chatType, "group");

    const onlyP2p = searchLocalChatsDetailed(dbPath, "", {
      myUserId: "999999",
      chatTypeFilter: "p2p",
    });
    assert.equal(onlyP2p.length, 1);
    assert.equal(onlyP2p[0].chatType, "p2p");
  });

  it("searches local senders excluding system and self, and resolves labels", () => {
    const dbPath = createFixtureDb();

    const allSenders = searchLocalSenders(dbPath, "", { myUserId: "999999" });
    assert.equal(allSenders.length, 2);
    assert.equal(allSenders.some((s) => s.senderId === "1"), false);
    assert.equal(allSenders.some((s) => s.senderId === "999999"), false);

    const byName = searchLocalSenders(dbPath, "王伟", { myUserId: "999999" });
    assert.equal(byName.length, 1);
    assert.equal(byName[0].senderId, "7000000000000000002");
    assert.equal(byName[0].recentChatName, "IP夜间需求自动化专项");

    assert.equal(findP2pChatIdBySenderId(dbPath, "7194257409186103298"), "7194361805740015617");

    const chatLabels = resolveLocalEntityLabels(
      dbPath,
      "chat",
      ["7194361805740015617", "7702323406804421904"],
      "999999",
    );
    assert.equal(chatLabels["7194361805740015617"], "汪睿麟");
    assert.equal(chatLabels["7702323406804421904"], "IP夜间需求自动化专项");

    const senderLabels = resolveLocalEntityLabels(
      dbPath,
      "sender",
      ["7194257409186103298", "7000000000000000002"],
      "999999",
    );
    assert.equal(senderLabels["7194257409186103298"], "汪睿麟");
    assert.equal(senderLabels["7000000000000000002"], "王伟");
  });

  it("parses lark search online JSON and strips highlight tags", () => {
    const raw = JSON.stringify([
      {
        type: "user",
        id: "7194257409186103298",
        title: "<h>汪睿麟</h>",
        summary: "抖音研发-平台产品基础",
      },
      {
        type: "group",
        id: "7702323406804421904",
        title: "IP夜间需求自动化专项",
        summary: "包含: <h>汪睿麟</h>",
      },
    ]);

    const parsed = parseLarkOnlineSearchOutput(raw);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      type: "user",
      id: "7194257409186103298",
      title: "汪睿麟",
      summary: "抖音研发-平台产品基础",
    });
    assert.deepEqual(parsed[1], {
      type: "group",
      id: "7702323406804421904",
      title: "IP夜间需求自动化专项",
      summary: "包含: 汪睿麟",
    });
    assert.deepEqual(parseLarkOnlineSearchOutput("not-json"), []);
  });

  it("extracts inline @mentions while ignoring emails, @all, and code blocks, and resolves userIds from sqlite", () => {
    const names = extractInlineAtMentionNames(
      "@赵敏 刚查了下问题，也请 @王伟 看下；联系 test@example.com，别理 `@Component` 和 ```\n@Ignored\n``` 还有 @所有人 @all",
    );
    assert.deepEqual(names, ["赵敏", "王伟"]);

    const dbPath = createFixtureDb();
    const resolved = resolveMentionUsersByNames(dbPath, "7702323406804421904", [
      "王伟",
      "汪睿麟",
      "不存在的人",
    ]);
    assert.deepEqual(resolved, [
      { userId: "7000000000000000002", name: "王伟" },
      { userId: "7194257409186103298", name: "汪睿麟" },
    ]);
  });

  it("resolves mentions across numeric userId, ou_ open_id, empty/omitted userId, and inline @name via 3-tier lookup", async () => {
    const dbPath = createFixtureDb();
    const dir = path.dirname(dbPath);
    const entityLabelsPath = path.join(dir, "paseo_entity_labels.json");
    upsertCachedSenders(entityLabelsPath, [{ senderId: "10001", name: "林晓明" }]);

    // Fake python binary that handles `search` and `send` and records invocations
    const logPath = path.join(dir, "cli_calls.jsonl");
    const fakePythonBin = path.join(dir, "fake-python.mjs");
    writeFileSync(
      fakePythonBin,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + "\\n");
if (args[2] === "search") {
  const query = args[3] || "";
  if (query === "张伟") {
    process.stdout.write(JSON.stringify([{ type: "user", id: "7000000000000000009", title: "<h>张伟</h>", summary: "研发" }]));
  } else {
    process.stdout.write("[]");
  }
  process.exit(0);
}
if (args[2] === "send") {
  process.stdout.write("sent ok msg_id=msg_mention_1");
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );
    chmodSync(fakePythonBin, 0o755);

    const paths = {
      ...resolvePaths(larkInboxSettings.schema.parse({ larkxHome: dir, larkxDir: dir })),
      pythonBin: fakePythonBin,
      dbPath,
      entityLabelsPath,
    };

    // 1. Direct resolution test covering numeric, ou_ open_id (DB), empty (cache), omitted (online), inline @name (DB)
    const resolved = await resolveInlineMentionsForSend(
      paths,
      "cn",
      "7702323406804421904",
      "请 @汪睿麟 和 @王伟 一起看下",
      [
        { userId: "7000000000000000001", name: "直传数字ID" },
        { userId: "ou_1234567890abcdef", name: "王伟" },
        { userId: "", name: "林晓明" },
        { name: "张伟" },
        { userId: "ou_unknown", name: "查无此人" },
      ],
    );
    assert.deepEqual(resolved, [
      { userId: "7000000000000000001", name: "直传数字ID" },
      { userId: "7000000000000000002", name: "王伟" },
      { userId: "7194257409186103298", name: "汪睿麟" },
      { userId: "10001", name: "林晓明" },
      { userId: "7000000000000000009", name: "张伟" },
    ]);

    // 2. End-to-end sendLarkReply: passes --mention for all resolved mentions and preserves @name fallback for unresolved explicit mention
    const sendRes = await sendLarkReply(paths, "cn", {
      chatId: "7702323406804421904",
      text: "测试环境发一下 @汪睿麟",
      replyMode: "direct",
      mentions: [
        { userId: "ou_1234567890abcdef", name: "王伟" },
        { name: "林晓明" },
        { userId: "ou_unknown", name: "查无此人" },
      ],
    });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.msgId, "msg_mention_1");

    const calls = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; stdin: string });
    const sendCall = calls.find((c) => c.args[2] === "send");
    assert.ok(sendCall, "expected larkx.cli send invocation");

    const mentionFlags: string[] = [];
    for (let i = 0; i < sendCall.args.length; i += 1) {
      if (sendCall.args[i] === "--mention" && sendCall.args[i + 1]) {
        mentionFlags.push(sendCall.args[i + 1]);
      }
    }
    assert.deepEqual(mentionFlags, [
      "7000000000000000002:王伟",
      "7194257409186103298:汪睿麟",
      "10001:林晓明",
    ]);
    // Resolved mentions not in body + unresolved explicit mention fallback are prefixed without duplicating @汪睿麟
    assert.equal(sendCall.stdin, "@王伟 @林晓明 @查无此人 测试环境发一下 @汪睿麟");
  });

  it("downloads message images via downloadLarkMessageImages CLI wrapper", async () => {
    const dbPath = createFixtureDb();
    const dir = path.dirname(dbPath);
    const fakePythonBin = path.join(dir, "fake-download-python.mjs");
    writeFileSync(
      fakePythonBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[2] === "download" && args[3] === "7716894326768340273") {
  const outIdx = args.indexOf("-o");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : "";
  process.stdout.write(JSON.stringify({
    msgId: "7716894326768340273",
    chatId: "1000000000000000003",
    msgType: 2,
    images: [{ index: 0, key: "img_v3_demo", path: outDir + "/7716894326768340273_0.jpg", contentType: "image/jpeg", bytes: 12345 }]
  }));
  process.exit(0);
}
process.stderr.write("not found");
process.exit(1);
`,
      "utf8",
    );
    chmodSync(fakePythonBin, 0o755);

    const paths = {
      ...resolvePaths(larkInboxSettings.schema.parse({ larkxHome: dir, larkxDir: dir })),
      pythonBin: fakePythonBin,
    };

    const okRes = await downloadLarkMessageImages(paths, "cn", {
      msgId: "7716894326768340273",
      chatId: "1000000000000000003",
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.images.length, 1);
    assert.equal(okRes.images[0]?.path, `${paths.mediaCacheDir}/7716894326768340273_0.jpg`);
    assert.equal(okRes.images[0]?.bytes, 12345);

    const errRes = await downloadLarkMessageImages(paths, "cn", { msgId: "non_existent" });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.images.length, 0);
  });
});
