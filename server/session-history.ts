import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const MAX_ARCHIVED_SESSIONS_PER_CHAT = 5;

export interface CleanTranscriptTurn {
  role: "user" | "assistant";
  timestamp: string;
  text: string;
}

export type ArchiveReason = "idle_timeout" | "config_changed" | "recreated" | "promoted";

export interface ArchivedChatSession {
  chatId: string;
  chatName: string;
  agentId: string;
  title: string;
  summary: string;
  startedAt: number;
  endedAt: number;
  turnCount: number;
  transcriptPath: string;
  reason: ArchiveReason;
}

export interface TimelineEntryLike {
  item: unknown;
  timestamp?: string;
}

export function isSessionIdleExpired(
  updatedAt: number,
  idleResetMinutes: number,
  nowMs: number = Date.now(),
): boolean {
  if (!Number.isFinite(idleResetMinutes) || idleResetMinutes <= 0) return false;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  return nowMs - updatedAt > idleResetMinutes * 60_000;
}

function unescapeXml(text: string): string {
  return text
    .replaceAll("&quot;", "\"")
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function stripToolNoise(text: string): string {
  return text
    .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi, "")
    .replace(/<tool_result\b[^>]*>[\s\S]*?<\/tool_result>/gi, "")
    .replace(/<function_calls\b[^>]*>[\s\S]*?<\/function_calls>/gi, "")
    .replace(/<function_results\b[^>]*>[\s\S]*?<\/function_results>/gi, "")
    .replace(/```(?:tool_call|tool_result|json-tool)\b[\s\S]*?```/gi, "");
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function sanitizeUserTurnText(rawText: string): string {
  const withoutHistoryBlock = rawText.replace(
    /\n*## 该会话近期已归档的历史上下文索引[\s\S]*$/m,
    "",
  );

  // Extract clean Feishu message content from bridge handoff prompts without boilerplate instructions.
  if (
    withoutHistoryBlock.includes("<feishu_messages") &&
    withoutHistoryBlock.includes("<feishu_message>")
  ) {
    const msgBlocks = withoutHistoryBlock.match(/<feishu_message>[\s\S]*?<\/feishu_message>/g) ?? [];
    const extracted: string[] = [];
    for (const block of msgBlocks) {
      const senderMatch = block.match(/<sender\b[^>]*name="([^"]*)"[^>]*\/>/);
      const tsMatch = block.match(/<timestamp\b[^>]*>([\s\S]*?)<\/timestamp>/);
      const contentMatch = block.match(/<content>([\s\S]*?)<\/content>/);
      const sender = unescapeXml(senderMatch?.[1] ?? "未知发送者").trim();
      const ts = unescapeXml(tsMatch?.[1] ?? "").trim();
      const content = normalizeWhitespace(stripToolNoise(unescapeXml(contentMatch?.[1] ?? "")));
      if (!content) continue;
      extracted.push(ts ? `[${ts}] ${sender}: ${content}` : `${sender}: ${content}`);
    }
    if (extracted.length > 0) {
      return extracted.join("\n");
    }
  }

  const strippedBoilerplate = withoutHistoryBlock.replace(
    /\n*## 处理要求（务必遵守）[\s\S]*$/m,
    "",
  );
  return normalizeWhitespace(stripToolNoise(strippedBoilerplate));
}

export function sanitizeAssistantTurnText(rawText: string): string {
  return normalizeWhitespace(stripToolNoise(rawText));
}

export function extractCleanTurnsFromTimeline(
  entries: ReadonlyArray<TimelineEntryLike>,
): CleanTranscriptTurn[] {
  const turns: CleanTranscriptTurn[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.item !== "object" || entry.item === null) continue;
    const item = entry.item as Record<string, unknown>;
    const type = item.type;
    if (type !== "user_message" && type !== "assistant_message") {
      // Drop tool_call, reasoning, todo, error, notification, compaction, plugin, provider_switch, etc.
      continue;
    }
    const rawText = typeof item.text === "string" ? item.text : "";
    const text =
      type === "user_message"
        ? sanitizeUserTurnText(rawText)
        : sanitizeAssistantTurnText(rawText);
    if (!text) continue;

    const role: CleanTranscriptTurn["role"] = type === "user_message" ? "user" : "assistant";
    const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : "";

    const prev = turns[turns.length - 1];
    if (prev && prev.role === role && prev.text === text) {
      continue;
    }
    turns.push({ role, timestamp, text });
  }
  return turns;
}

export function formatTimestampMs(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
  try {
    const d = new Date(tsMs);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return String(tsMs);
  }
}

function truncateLine(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export function buildArchivedSessionSummary(
  turns: ReadonlyArray<CleanTranscriptTurn>,
  fallbackTitle: string,
): string {
  if (turns.length === 0) {
    return truncateLine(fallbackTitle || "无有效对话文本记录", 160);
  }
  const firstUser = turns.find((t) => t.role === "user");
  const lastUser = [...turns].reverse().find((t) => t.role === "user");
  const lastAssistant = [...turns].reverse().find((t) => t.role === "assistant");

  const parts: string[] = [];
  if (firstUser) {
    parts.push(`话题: ${truncateLine(firstUser.text, 70)}`);
  }
  if (lastUser && lastUser !== firstUser) {
    parts.push(`最近来信: ${truncateLine(lastUser.text, 55)}`);
  }
  if (lastAssistant) {
    parts.push(`结论: ${truncateLine(lastAssistant.text, 75)}`);
  }
  return truncateLine(parts.join(" | ") || fallbackTitle, 180);
}

function safePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
  return (cleaned || "unknown").slice(0, 120);
}

export function formatCleanTranscriptMarkdown(
  meta: {
    chatId: string;
    chatName: string;
    agentId: string;
    title: string;
    startedAt: number;
    endedAt: number;
    reason: ArchiveReason;
  },
  turns: ReadonlyArray<CleanTranscriptTurn>,
): string {
  const headerLines = [
    `# ${meta.title || meta.chatName || meta.chatId}`,
    `- chatId: ${meta.chatId}`,
    `- chatName: ${meta.chatName || meta.chatId}`,
    `- agentId: ${meta.agentId}`,
    `- startedAt: ${formatTimestampMs(meta.startedAt)}`,
    `- endedAt: ${formatTimestampMs(meta.endedAt)}`,
    `- reason: ${meta.reason}`,
    `- turns: ${turns.length}`,
    "",
  ];

  const bodyLines = turns.map((turn, idx) => {
    const roleLabel = turn.role === "user" ? "User" : "Assistant";
    const tsPart = turn.timestamp ? ` [${turn.timestamp}]` : "";
    return `## Turn ${idx + 1} · ${roleLabel}${tsPart}\n${turn.text}`;
  });

  return `${headerLines.join("\n")}\n${bodyLines.join("\n\n")}\n`;
}

const TURN_HEADER_RE = /^## Turn \d+ · (User|Assistant)(?: \[([^\]]*)\])?\s*$/;

export function parseCleanTranscriptMarkdown(markdown: string): CleanTranscriptTurn[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const turns: CleanTranscriptTurn[] = [];
  let current: { role: "user" | "assistant"; timestamp: string; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.lines.join("\n").trim();
    if (text) {
      turns.push({ role: current.role, timestamp: current.timestamp, text });
    }
    current = null;
  };

  for (const line of lines) {
    const match = line.match(TURN_HEADER_RE);
    if (match) {
      flush();
      current = {
        role: match[1] === "User" ? "user" : "assistant",
        timestamp: match[2] ?? "",
        lines: [],
      };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return turns;
}

export function isPathInsideDir(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function writeCleanTranscriptFile(
  chatSessionsDir: string,
  meta: {
    chatId: string;
    chatName: string;
    agentId: string;
    title: string;
    startedAt: number;
    endedAt: number;
    reason: ArchiveReason;
  },
  turns: ReadonlyArray<CleanTranscriptTurn>,
): string {
  const chatDir = path.join(chatSessionsDir, safePathSegment(meta.chatId));
  mkdirSync(chatDir, { recursive: true });
  const filePath = path.join(chatDir, `${safePathSegment(meta.agentId)}.md`);
  const content = formatCleanTranscriptMarkdown(meta, turns);
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
  return filePath;
}

export function readCleanTranscriptTurns(
  chatSessionsDir: string,
  transcriptPath: string,
): CleanTranscriptTurn[] {
  if (!transcriptPath || !isPathInsideDir(chatSessionsDir, transcriptPath)) {
    return [];
  }
  if (!existsSync(transcriptPath)) {
    return [];
  }
  try {
    const raw = readFileSync(transcriptPath, "utf8");
    return parseCleanTranscriptMarkdown(raw);
  } catch {
    return [];
  }
}

export function pruneArchivedSessions(
  existing: ReadonlyArray<ArchivedChatSession>,
  incoming: ArchivedChatSession,
  maxPerChat: number = MAX_ARCHIVED_SESSIONS_PER_CHAT,
): { kept: ArchivedChatSession[]; evicted: ArchivedChatSession[] } {
  const cap = Math.max(1, maxPerChat);
  const deduped = [
    incoming,
    ...existing.filter((item) => item.agentId !== incoming.agentId),
  ].sort((a, b) => b.endedAt - a.endedAt);

  return {
    kept: deduped.slice(0, cap),
    evicted: deduped.slice(cap),
  };
}

export function removeEvictedTranscriptFiles(
  chatSessionsDir: string,
  evicted: ReadonlyArray<ArchivedChatSession>,
): void {
  for (const session of evicted) {
    if (!session.transcriptPath) continue;
    if (!isPathInsideDir(chatSessionsDir, session.transcriptPath)) continue;
    try {
      if (existsSync(session.transcriptPath)) {
        rmSync(session.transcriptPath, { force: true });
      }
    } catch {
      // ignore cleanup failures
    }
  }
}

export function appendArchivedSessionIndexToPrompt(
  prompt: string,
  chatId: string,
  sessions: ReadonlyArray<ArchivedChatSession>,
): string {
  if (sessions.length === 0) return prompt;
  const rows = sessions.map((s, idx) => {
    const startLabel = formatTimestampMs(s.startedAt) || "?";
    const endLabel = formatTimestampMs(s.endedAt) || "?";
    return `${idx + 1}. [${startLabel} ~ ${endLabel}] agentId=\`${s.agentId}\` | 标题: ${s.title} | 轮次: ${s.turnCount} | 摘要: ${s.summary}`;
  });
  return [
    prompt,
    "",
    "## 该会话近期已归档的历史上下文索引（按需只读查阅）",
    `当前飞书会话（chat_id=${chatId}）已开启全新上下文窗口；以下为最近 ${sessions.length} 次轮换归档的干净历史索引。若新消息涉及前文延续，可调用只读工具 \`lark_read_session_history\` 按关键词检索（\`mode="search"\`）或分页读取片段（\`mode="read"\`），无需读取原始噪点日志：`,
    ...rows,
  ].join("\n");
}
