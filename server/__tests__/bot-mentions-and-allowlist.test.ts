import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { larkInboxSettings } from "../../shared/contracts";
import { isBotSenderAllowed } from "../bridge";
import type { OutboundInquiry } from "../inquiries";
import {
  matchChatMembersByNames,
  parseChatChattersResponse,
  resolveInlineMentionsForSend,
} from "../lark-cli";
import { resolvePaths } from "../paths";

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

describe("group member mention resolution (including bots & agents)", () => {
  it("parses chatters and groupNicknames from PullChatChattersResponse", () => {
    const raw = JSON.stringify({
      chatters: {
        "7673781639872400347": {
          id: "7673781639872400347",
          type: 2,
          name: "骆家豪的外接大脑",
          botConfig: { withBotTag: "bot", isAgent: true },
        },
        "7038409417817292802": {
          id: "7038409417817292802",
          type: 1,
          name: "骆家豪",
          enUsName: "Jiahao Luo",
        },
      },
      groupNicknames: {
        "7038409417817292802": "家豪哥",
      },
      nextCursor: "cursor_page_2",
    });

    const parsed = parseChatChattersResponse(raw);
    assert.equal(parsed.nextCursor, "cursor_page_2");
    assert.equal(parsed.members.length, 2);

    const matched = matchChatMembersByNames(parsed.members, ["骆家豪的外接大脑", "家豪哥"]);
    assert.deepEqual(matched, [
      { userId: "7673781639872400347", name: "骆家豪的外接大脑" },
      { userId: "7038409417817292802", name: "家豪哥" },
    ]);
  });

  it("falls back to group member lookup in resolveInlineMentionsForSend when DB and cache miss", async () => {
    const larkxHome = makeTempDir("lark-mention-members-");
    const settings = larkInboxSettings.schema.parse({ larkxHome });
    const paths = resolvePaths(settings);

    const calledWith: Array<{ chatId: string; names: string[] }> = [];
    const resolved = await resolveInlineMentionsForSend(
      paths,
      "feishu",
      "7716863206714690575",
      "@骆家豪的外接大脑 帮忙查下预览 503",
      [],
      {
        queryChatMembers: async (_p, _r, chatId, names) => {
          calledWith.push({ chatId, names });
          return [{ userId: "7673781639872400347", name: "骆家豪的外接大脑" }];
        },
      },
    );

    assert.deepEqual(calledWith, [
      { chatId: "7716863206714690575", names: ["骆家豪的外接大脑"] },
    ]);
    assert.deepEqual(resolved, [
      { userId: "7673781639872400347", name: "骆家豪的外接大脑" },
    ]);
  });
});

describe("bot/agent sender allowlist and outbound inquiry exemption", () => {
  const baseInquiry: OutboundInquiry = {
    id: "inq-1",
    originAgentId: "agent-1",
    chatId: "7716863206714690575",
    chatName: "xagent app用例自动化研发落地",
    chatType: "group",
    anchor: "",
    sentMsgId: "7719435836588067841",
    questionText: "@骆家豪的外接大脑 麻烦帮忙查下预览 503",
    targetUserIds: ["7673781639872400347"],
    targetNames: ["骆家豪的外接大脑"],
    createdAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    replyCount: 0,
    previousQuotes: [
      { sentMsgId: "7719435437235817491", anchor: "", expiresAt: Date.now() + 3600_000 },
    ],
  };

  it("blocks bots by default when no allowlist or inquiry matches", () => {
    const settings = larkInboxSettings.schema.parse({});
    assert.equal(settings.includeBots, false);
    assert.equal(settings.botAllowSenders, "");

    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "7673781639872400347",
          senderName: "骆家豪的外接大脑",
          chatType: "group",
          parentId: "",
          anchor: "",
        },
        null,
      ),
      false,
    );
  });

  it("allows bots matching static botAllowSenders by name or userId", () => {
    const settings = larkInboxSettings.schema.parse({
      includeBots: false,
      botAllowSenders: "骆家豪的外接大脑, 999888777",
    });

    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "7673781639872400347",
          senderName: "骆家豪的外接大脑",
          chatType: "group",
          parentId: "",
          anchor: "",
        },
        null,
      ),
      true,
    );

    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "999888777",
          senderName: "告警助手",
          chatType: "group",
          parentId: "",
          anchor: "",
        },
        null,
      ),
      true,
    );

    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "111222333",
          senderName: "其他告警机器人",
          chatType: "group",
          parentId: "",
          anchor: "",
        },
        null,
      ),
      false,
    );
  });

  it("exempts targeted bot/agent replies for outbound inquiries while still blocking unrelated bots", () => {
    const settings = larkInboxSettings.schema.parse({ includeBots: false });

    // Targeted bot replying in group
    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "7673781639872400347",
          senderName: "骆家豪的外接大脑",
          chatType: "group",
          parentId: "",
          anchor: "",
        },
        baseInquiry,
      ),
      true,
    );

    // Bot directly quoting our outbound message (even if name didn't match)
    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "888888888",
          senderName: "新改名的智能体",
          chatType: "group",
          parentId: "7719435836588067841",
          anchor: "",
        },
        baseInquiry,
      ),
      true,
    );

    // Unrelated bot in the same group (not targeted and didn't quote) stays blocked
    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "555555555",
          senderName: "CI 告警机器人",
          chatType: "group",
          parentId: "",
          anchor: "",
        },
        baseInquiry,
      ),
      false,
    );

    // P2P outbound inquiry to a bot is always allowed
    assert.equal(
      isBotSenderAllowed(
        settings,
        {
          senderId: "7673781639872400347",
          senderName: "骆家豪的外接大脑",
          chatType: "p2p",
          parentId: "",
          anchor: "",
        },
        { ...baseInquiry, chatType: "p2p", targetUserIds: [], targetNames: [] },
      ),
      true,
    );
  });
});
