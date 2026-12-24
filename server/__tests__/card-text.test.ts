import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import type { LarkMessageBridge } from "../bridge";
import {
  extractCardTextFromJsonCard,
  formatStoredMessageContent,
} from "../card-text";
import { readRecentMessages } from "../sqlite-reader";
import { DraftStore } from "../store";
import { createLarkAgentTools } from "../tools";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-lark-card-test-"));
  tempDirs.push(dir);
  return dir;
}

function createMessagesDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE chats (
      chat_id TEXT PRIMARY KEY,
      name TEXT DEFAULT '',
      chat_type INTEGER DEFAULT 2
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      msg_id TEXT,
      chat_id TEXT,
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
      create_time INTEGER DEFAULT 1000,
      direction TEXT DEFAULT 'in'
    );
  `);
  return db;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Feishu card text extraction and lark_read_messages hydration", () => {
  it("extracts full Schema 2.0 card text from newBody, skips upgrade fallback body, and does not truncate", () => {
    const longSections = Array.from({ length: 18 }, (_, i) => ({
      tag: "markdown",
      id: `sec_${i}`,
      property: {
        elements: [
          {
            tag: "plain_text",
            property: {
              content: `异常明细 #${i + 1}: /webcast/ip/wiki/endpoint_${i + 1} 返回 502 Bad Gateway，耗时 ${1200 + i * 50}ms，影响用户 ${10000 + i}。`,
            },
          },
          { tag: "br", property: {} },
          {
            tag: "link",
            property: {
              content: `LogID-${i + 1}`,
              url: { url: `https://cloud.bytedance.net/argos/log/${i + 1}` },
            },
          },
        ],
      },
    }));

    const schema2Card = {
      schema: "2.0",
      header: {
        tag: "card_header",
        property: {
          title: { tag: "plain_text", property: { content: "【P1】IP社区 · 接口错误" } },
          textTagList: [
            { tag: "text_tag", property: { text: { tag: "plain_text", property: { content: "P1" } } } },
          ],
        },
      },
      body: {
        elements: [
          {
            tag: "markdown",
            property: {
              elements: [
                {
                  tag: "plain_text",
                  property: { content: "请升级至最新版本客户端，以查看内容" },
                },
              ],
            },
          },
        ],
      },
      newBody: {
        tag: "body",
        property: {
          elements: [
            ...longSections,
            {
              tag: "table",
              property: {
                columns: [
                  { name: "c0", displayName: "模块" },
                  { name: "c1", displayName: "状态" },
                ],
                rows: [
                  {
                    c0: { data: { tag: "plain_text", property: { content: "编辑器" } } },
                    c1: { data: { tag: "plain_text", property: { content: "失败" } } },
                  },
                ],
              },
            },
            {
              tag: "collapsible_panel",
              fallback: {
                tag: "fallback_text",
                property: {
                  text: { tag: "plain_text", property: { content: "请升级至最新版本客户端，以查看内容" } },
                },
              },
              property: {
                header: {
                  title: { tag: "plain_text", property: { content: "更多排查建议" } },
                },
                elements: [
                  {
                    tag: "code_block",
                    property: {
                      contents: [{ contents: [{ content: "SELECT * FROM alerts LIMIT 5;\n" }] }],
                    },
                  },
                ],
              },
            },
            {
              tag: "button",
              property: {
                text: { tag: "plain_text", property: { content: "查看 Slardar" } },
                actions: [
                  {
                    type: "open_url",
                    action: { pcURL: "https://slardar.bytedance.net/alarm/4469750" },
                  },
                ],
              },
            },
          ],
        },
      },
    };

    const jsonCard = JSON.stringify(schema2Card);
    assert.ok(jsonCard.length > 4000, "fixture jsonCard should exceed legacy 2000-char limit");

    const text = extractCardTextFromJsonCard(jsonCard);
    assert.ok(text);
    assert.ok(text.startsWith("[卡片] 【P1】IP社区 · 接口错误 [P1]\n"));
    assert.equal(text.includes("请升级至最新版本客户端"), false);
    assert.ok(text.includes("异常明细 #1:"));
    assert.ok(text.includes("异常明细 #18:"));
    assert.ok(text.includes("[LogID-18](https://cloud.bytedance.net/argos/log/18)"));
    assert.ok(text.includes("| 模块 | 状态 |"));
    assert.ok(text.includes("| 编辑器 | 失败 |"));
    assert.ok(text.includes("### 更多排查建议"));
    assert.ok(text.includes("SELECT * FROM alerts LIMIT 5;"));
    assert.ok(text.includes("[查看 Slardar](https://slardar.bytedance.net/alarm/4469750)"));
  });

  it("does not duplicate markdown_v1 fallback and handles Schema 1.0 div.fields", () => {
    const schema1Card = {
      header: {
        tag: "card_header",
        property: {
          title: { tag: "plain_text", property: { content: "工单更新" } },
        },
      },
      body: {
        elements: [
          {
            tag: "markdown_v1",
            property: {
              elements: [{ tag: "plain_text", property: { content: "唯一正文内容" } }],
            },
            fallback: {
              tag: "markdown",
              property: {
                elements: [{ tag: "plain_text", property: { content: "唯一正文内容" } }],
              },
            },
          },
          {
            tag: "div",
            property: {
              fields: [
                {
                  text: {
                    tag: "markdown",
                    property: {
                      elements: [
                        { tag: "plain_text", property: { content: "链接：" } },
                        {
                          tag: "link",
                          property: {
                            content: "详情页",
                            url: { url: "https://example.com/detail" },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    };

    const text = extractCardTextFromJsonCard(JSON.stringify(schema1Card))!;
    assert.equal(text.split("唯一正文内容").length - 1, 1);
    assert.ok(text.includes("链接：[详情页](https://example.com/detail)"));
  });

  it("classifies local DB card rows accurately for local extraction vs remote hydration", () => {
    const fullJsonCard = JSON.stringify({
      header: { tag: "card_header", property: { title: { tag: "plain_text", property: { content: "日报" } } } },
      body: {
        elements: [
          {
            tag: "markdown",
            property: { elements: [{ tag: "plain_text", property: { content: "完整正文结尾标记_END_999" } }] },
          },
        ],
      },
    });
    const fullContentData = JSON.stringify({
      cardHeader: { title: "日报" },
      jsonCard: fullJsonCard,
    });
    const localResolved = formatStoredMessageContent(
      `[卡片] 日报 ${fullJsonCard.slice(0, 60)}`,
      fullContentData,
      14,
    );
    assert.equal(localResolved.needsRemoteHydration, false);
    assert.ok(localResolved.content.includes("完整正文结尾标记_END_999"));

    // Truncated content_data (invalid JSON at 20k boundary)
    const truncatedContentData =
      '{"type":2,"jsonCard":"{\\"schema\\":\\"2.0\\",\\"newBody\\":{\\"elements\\":[{\\"tag\\":\\"plain_text\\",\\"property\\":{\\"content\\":\\"摘要开头部分\\"}}';
    const truncatedRes = formatStoredMessageContent(
      '[卡片] 长报警卡片 {"body":{"elements":[{"tag":"plain_text","property":{"content":"请升级至最新版本客户端"}}]}}',
      truncatedContentData,
      14,
    );
    assert.equal(truncatedRes.needsRemoteHydration, true);
    assert.ok(truncatedRes.content.includes("摘要开头部分"));
    assert.equal(truncatedRes.content.includes('{"body":'), false);

    // Header-only card pulled with legacy x-command-version=5.7.0 (missing jsonCard)
    const legacyNoJsonCardData = JSON.stringify({
      type: 2,
      cardVersion: 1,
      cardHeader: { title: "风神通知" },
      richtext: { innerText: "Upgrade to the latest app version to view the content" },
    });
    const legacyRes = formatStoredMessageContent("[卡片] 风神通知", legacyNoJsonCardData, 14);
    assert.equal(legacyRes.needsRemoteHydration, true);

    // Simple clean card without raw JSON or cardVersion metadata
    const plainCard = formatStoredMessageContent("[卡片] 本周周报提醒：周五 18:00 前提交", "", 14);
    assert.equal(plainCard.needsRemoteHydration, false);
    assert.equal(plainCard.content, "[卡片] 本周周报提醒：周五 18:00 前提交");
  });

  it("hydrates truncated cards in lark_read_messages, caches results, and falls back gracefully on failure", async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, "messages.db");
    const db = createMessagesDb(dbPath);
    const fullLocalJsonCard = JSON.stringify({
      header: { tag: "card_header", property: { title: { tag: "plain_text", property: { content: "本地完整卡" } } } },
      body: {
        elements: [
          { tag: "markdown", property: { elements: [{ tag: "plain_text", property: { content: "本地即可解出完整尾部" } }] } },
        ],
      },
    });
    const stmt = db.prepare(`
      INSERT INTO messages (msg_id, chat_id, sender_id, sender_name, msg_type, msg_type_name, content, content_data, position, create_time, direction)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      "7722000000000000001",
      "7623000000000000001",
      "bot_1",
      "报警机器人",
      14,
      "CARD",
      `[卡片] 本地完整卡 ${fullLocalJsonCard.slice(0, 40)}`,
      JSON.stringify({ cardHeader: { title: "本地完整卡" }, jsonCard: fullLocalJsonCard }),
      1,
      1700000001,
      "in",
    );
    stmt.run(
      "7722000000000000002",
      "7623000000000000001",
      "bot_1",
      "报警机器人",
      14,
      "CARD",
      '[卡片] 超长报警卡 {"body":{"elements":[{"tag":"plain_text","property":{"content":"环境：pro',
      '{"type":2,"richtext":{"elements":{}},"jsonCard":"{\\"newBody\\":{\\"elements\\":[{\\"tag\\":\\"plain_text\\",\\"property\\":{\\"content\\":\\"前段摘要\\"}}',
      2,
      1700000002,
      "in",
    );
    db.close();

    // Verify readRecentMessages flags only the truncated card
    const recent = readRecentMessages(dbPath, "7623000000000000001", 10);
    assert.equal(recent.length, 2);
    assert.equal(recent[0].needsCardHydration, false);
    assert.ok(recent[0].content.includes("本地即可解出完整尾部"));
    assert.equal(recent[1].needsCardHydration, true);

    const hydratedCalls: string[][] = [];
    const store = new DraftStore(path.join(dir, "state.json"));
    const tools = createLarkAgentTools({
      server: {} as never,
      getSettings: () =>
        larkInboxSettings.schema.parse({
          larkxHome: dir,
        }),
      store,
      bridge: {} as LarkMessageBridge,
      hydrateCardMessages: async (_paths, _region, msgIds) => {
        hydratedCalls.push(msgIds);
        return new Map([
          ["7722000000000000002", "[卡片] 超长报警卡\n环境：production\n完整堆栈与尾段结论_FULL_OK"],
        ]);
      },
    });
    const readTool = tools.find((t) => t.name === "lark_read_messages")!;

    const res1 = await readTool.execute({ chatId: "7623000000000000001", limit: 10 }, {} as never);
    assert.deepEqual(hydratedCalls, [["7722000000000000002"]]);
    assert.ok((res1.text ?? "").includes("本地即可解出完整尾部"));
    assert.ok((res1.text ?? "").includes("完整堆栈与尾段结论_FULL_OK"));
    const sc = res1.structuredContent as { messages: Array<Record<string, unknown>> };
    assert.equal("needsCardHydration" in sc.messages[0], false);
    assert.equal("needsCardHydration" in sc.messages[1], false);

    // Second call uses in-memory cache and does not re-fetch
    const res2 = await readTool.execute({ chatId: "7623000000000000001", limit: 10 }, {} as never);
    assert.equal(hydratedCalls.length, 1);
    assert.ok((res2.text ?? "").includes("完整堆栈与尾段结论_FULL_OK"));

    // Graceful degradation when remote hydration fails
    const toolsOffline = createLarkAgentTools({
      server: {} as never,
      getSettings: () =>
        larkInboxSettings.schema.parse({
          larkxHome: dir,
        }),
      store,
      bridge: {} as LarkMessageBridge,
      hydrateCardMessages: async () => {
        throw new Error("network unreachable");
      },
    });
    const readToolOffline = toolsOffline.find((t) => t.name === "lark_read_messages")!;
    const resOffline = await readToolOffline.execute(
      { chatId: "7623000000000000001", limit: 10 },
      {} as never,
    );
    assert.ok((resOffline.text ?? "").includes("前段摘要"));
    assert.equal((resOffline.text ?? "").includes('{"body":'), false);
  });
});
