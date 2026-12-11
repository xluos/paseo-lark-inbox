import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearEntityLabelNegativeCache,
  filterIdsEligibleForOnlineLookup,
  findCachedP2pChatIdBySenderId,
  findCachedSendersByNames,
  markOnlineLookupMisses,
  resolveCachedChatMeta,
  resolveCachedEntityLabels,
  searchCachedChats,
  searchCachedSenders,
  upsertCachedChats,
  upsertCachedSenders,
} from "../entity-labels";

const tempDirs: string[] = [];

function createTempCachePath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lark-entity-labels-"));
  tempDirs.push(dir);
  return path.join(dir, "paseo_entity_labels.json");
}

afterEach(() => {
  clearEntityLabelNegativeCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("entity-labels cache", () => {
  it("persists and resolves chat and sender labels", () => {
    const cachePath = createTempCachePath();

    upsertCachedChats(cachePath, [
      { chatId: "1000000000000000003", chatName: "项目联调群", chatType: "group" },
      { chatId: "12345", chatName: "12345", chatType: "group" },
    ]);
    upsertCachedSenders(cachePath, [{ senderId: "9001", name: "张三" }]);

    assert.deepEqual(resolveCachedChatMeta(cachePath, "1000000000000000003"), {
      chatName: "项目联调群",
      chatType: "group",
    });
    assert.equal(resolveCachedChatMeta(cachePath, "12345"), null);
    assert.deepEqual(resolveCachedEntityLabels(cachePath, "chat", ["1000000000000000003", "12345"]), {
      "1000000000000000003": "项目联调群",
    });
    assert.deepEqual(resolveCachedEntityLabels(cachePath, "sender", ["9001", "9999"]), {
      "9001": "张三",
    });
  });

  it("preserves known chatType when subsequent update has unknown type", () => {
    const cachePath = createTempCachePath();
    upsertCachedChats(cachePath, [
      { chatId: "1000000000000000003", chatName: "旧群名", chatType: "topic_group" },
    ]);
    upsertCachedChats(cachePath, [
      { chatId: "1000000000000000003", chatName: "项目联调群", chatType: "unknown" },
    ]);

    assert.deepEqual(resolveCachedChatMeta(cachePath, "1000000000000000003"), {
      chatName: "项目联调群",
      chatType: "topic_group",
    });
  });

  it("throttles repeated online lookups for missed numeric IDs and clears on upsert", () => {
    const cachePath = createTempCachePath();
    const now = 1_000_000;

    assert.deepEqual(
      filterIdsEligibleForOnlineLookup("chat", ["1000000000000000003", "not-a-num"], now),
      ["1000000000000000003"],
    );

    markOnlineLookupMisses("chat", ["1000000000000000003"], now);
    assert.deepEqual(
      filterIdsEligibleForOnlineLookup("chat", ["1000000000000000003"], now + 1000),
      [],
    );
    assert.deepEqual(
      filterIdsEligibleForOnlineLookup("chat", ["1000000000000000003"], now + 11 * 60 * 1000),
      ["1000000000000000003"],
    );

    upsertCachedChats(cachePath, [
      { chatId: "1000000000000000003", chatName: "项目联调群", chatType: "group" },
    ]);
    assert.deepEqual(
      filterIdsEligibleForOnlineLookup("chat", ["1000000000000000003"], now + 1000),
      ["1000000000000000003"],
    );
  });

  it("caches sender p2pChatId mapping and supports local search for cached chats and senders", () => {
    const cachePath = createTempCachePath();

    upsertCachedSenders(cachePath, [
      { senderId: "10001", name: "林晓明", p2pChatId: "7700001" },
      { senderId: "10002", name: "王小红" },
    ]);
    // Updating only name preserves p2pChatId
    upsertCachedSenders(cachePath, [{ senderId: "10001", name: "林晓明" }]);

    assert.equal(findCachedP2pChatIdBySenderId(cachePath, "10001"), "7700001");
    assert.equal(findCachedP2pChatIdBySenderId(cachePath, "10002"), null);
    assert.deepEqual(findCachedSendersByNames(cachePath, ["林晓明", "不存在"]), [
      { userId: "10001", name: "林晓明" },
    ]);
    assert.deepEqual(searchCachedSenders(cachePath, "晓明"), [
      { senderId: "10001", name: "林晓明" },
    ]);

    upsertCachedChats(cachePath, [
      { chatId: "1000000000000000003", chatName: "项目联调群", chatType: "group" },
      { chatId: "7700001", chatName: "林晓明", chatType: "p2p" },
    ]);

    assert.deepEqual(
      searchCachedChats(cachePath, "联调", { chatTypeFilter: "group" }).map((c) => c.chatId),
      ["1000000000000000003"],
    );
    assert.deepEqual(
      searchCachedChats(cachePath, "晓明", { chatTypeFilter: "p2p" }).map((c) => c.chatId),
      ["7700001"],
    );
    assert.deepEqual(
      searchCachedChats(cachePath, "晓明", { chatTypeFilter: "group" }),
      [],
    );
  });
});
