import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { larkInboxSettings } from "../../shared/contracts";
import type { LarkMessageBridge } from "../bridge";
import { resolvePaths } from "../paths";
import { DraftStore } from "../store";
import { createLarkAgentTools } from "../tools";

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

describe("lark_read_messages afterMsgId", () => {
  it("returns only follow-up messages after exact or numeric afterMsgId", async () => {
    const dir = makeTempDir("lark-after-msg-");
    const settings = larkInboxSettings.schema.parse({ larkxHome: dir });
    const paths = resolvePaths(settings);

    const db = new DatabaseSync(paths.dbPath);
    db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT,
        msg_id TEXT,
        sender_id TEXT,
        sender_name TEXT,
        direction TEXT,
        content TEXT,
        create_time INTEGER,
        anchor TEXT,
        position INTEGER
      );
    `);
    const insert = db.prepare(
      `INSERT INTO messages (chat_id, msg_id, sender_id, sender_name, direction, content, create_time, anchor, position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("7001", "1001", "me", "我", "out", "这个问题上线了吗", 1000, "", 1);
    insert.run("7001", "1002", "u2", "张三", "in", "刚推上 PPE 了", 2000, "", 2);
    insert.run("7001", "1003", "u2", "张三", "in", "你可以测一下", 3000, "", 3);
    db.close();

    const store = new DraftStore(paths.statePath);
    const mockServer = {
      notifications: { async send() {} },
    } as unknown as PluginServerContext;
    const mockBridge = {
      getRecentBatch: () => null,
    } as unknown as LarkMessageBridge;

    const tools = createLarkAgentTools({
      server: mockServer,
      getSettings: () => settings,
      store,
      bridge: mockBridge,
    });
    const readTool = tools.find((t) => t.name === "lark_read_messages")!;
    const execCtx = { agent: { id: "external-mcp" } } as unknown as Parameters<
      typeof readTool.execute
    >[1];

    // Exact afterMsgId match
    const res1 = await readTool.execute({ chatId: "7001", limit: 20, afterMsgId: "1001" }, execCtx);
    const data1 = res1.structuredContent as { count: number; messages: Array<{ msgId: string }> };
    assert.equal(data1.count, 2);
    assert.deepEqual(
      data1.messages.map((m) => m.msgId),
      ["1002", "1003"],
    );

    // Numeric fallback when afterMsgId is not present in DB yet
    const res2 = await readTool.execute({ chatId: "7001", limit: 20, afterMsgId: "1002" }, execCtx);
    const data2 = res2.structuredContent as { count: number; messages: Array<{ msgId: string }> };
    assert.equal(data2.count, 1);
    assert.deepEqual(
      data2.messages.map((m) => m.msgId),
      ["1003"],
    );

    // No newer messages after latest
    const res3 = await readTool.execute({ chatId: "7001", limit: 20, afterMsgId: "1003" }, execCtx);
    const data3 = res3.structuredContent as { count: number };
    assert.equal(data3.count, 0);
    assert.ok((res3.text ?? "").includes("暂无新消息"));
  });
});

describe("mcp-server.mjs stdio bridge", () => {
  it("handles initialize, tools/list, and tools/call over Unix socket IPC", async () => {
    const dir = makeTempDir("lark-mcp-");
    const sockPath = path.join(dir, "test.sock");
    const receivedPayloads: Array<Record<string, unknown>> = [];

    const mockIpc = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
        receivedPayloads.push(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            text: `mock-ok:${parsed.action}`,
            structuredContent: { action: parsed.action },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockIpc.listen(sockPath, () => resolve()));

    try {
      const mcpPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../mcp-server.mjs");
      const child = spawn("node", [mcpPath], {
        env: { ...process.env, PASEO_LARK_IPC_SOCKET: sockPath },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const responses: Array<Record<string, unknown>> = [];
      let stdoutBuf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuf += chunk;
        let idx = stdoutBuf.indexOf("\n");
        while (idx !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line));
          idx = stdoutBuf.indexOf("\n");
        }
      });

      const waitForCount = async (target: number) => {
        const deadline = Date.now() + 5000;
        while (responses.length < target && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(responses.length >= target, `expected ${target} responses, got ${responses.length}`);
      };

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "lark_read_messages", arguments: { chatId: "7001", afterMsgId: "1001" } },
        })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "lark_ask_chat",
            arguments: {
              chatId: "7001",
              markdown: false,
              images: ["/tmp/shot.png"],
              files: ["/tmp/report.pdf"],
              forwardMsgIds: ["m1"],
              forwardMerge: true,
            },
          },
        })}\n`,
      );

      await waitForCount(4);
      child.stdin.end();
      await new Promise<void>((resolve) => child.on("exit", () => resolve()));

      const initResult = responses[0].result as { instructions: string; serverInfo: { name: string } };
      assert.equal(initResult.serverInfo.name, "paseo-lark");
      assert.ok(initResult.instructions.includes("lark_read_messages"));

      const listResult = responses[1].result as {
        tools: Array<{ name: string; inputSchema: { required?: string[]; properties?: Record<string, unknown> } }>;
      };
      assert.deepEqual(
        listResult.tools.map((t) => t.name),
        [
          "lark_bound_chats",
          "lark_search_chats",
          "lark_read_messages",
          "lark_download_message_image",
          "lark_ask_chat",
        ],
      );
      const askToolSchema = listResult.tools.find((t) => t.name === "lark_ask_chat")!.inputSchema;
      assert.deepEqual(askToolSchema.required, ["chatId"]);
      assert.ok(askToolSchema.properties?.images);
      assert.ok(askToolSchema.properties?.files);
      assert.ok(askToolSchema.properties?.markdown);
      assert.ok(askToolSchema.properties?.forwardMsgIds);
      assert.ok(askToolSchema.properties?.forwardMerge);

      const callResult = responses[2].result as { content: Array<{ text: string }> };
      assert.equal(callResult.content[0].text, "mock-ok:read_messages");
      assert.equal(receivedPayloads[0].action, "read_messages");
      assert.equal(receivedPayloads[0].chatId, "7001");
      assert.equal(receivedPayloads[0].afterMsgId, "1001");

      const askCallResult = responses[3].result as { content: Array<{ text: string }> };
      assert.equal(askCallResult.content[0].text, "mock-ok:ask_chat");
      assert.equal(receivedPayloads[1].action, "ask_chat");
      assert.equal(receivedPayloads[1].markdown, false);
      assert.deepEqual(receivedPayloads[1].images, ["/tmp/shot.png"]);
      assert.deepEqual(receivedPayloads[1].files, ["/tmp/report.pdf"]);
      assert.deepEqual(receivedPayloads[1].forwardMsgIds, ["m1"]);
      assert.equal(receivedPayloads[1].forwardMerge, true);
    } finally {
      await new Promise<void>((resolve) => mockIpc.close(() => resolve()));
    }
  });
});
