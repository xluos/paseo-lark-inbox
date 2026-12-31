import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AI_REPLY_WATERMARK, type ChatType, type ReplyMode } from "../shared/contracts";
import { extractCardTextFromJsonCard } from "./card-text";
import {
  findCachedSendersByNames,
  upsertCachedChats,
  upsertCachedSenders,
} from "./entity-labels";
import { expandHome, type ResolvedPaths } from "./paths";
import { resolveMentionUsersByNames, type QuotedMessageSummary } from "./sqlite-reader";

export interface CommandOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export function runProcess(
  command: string,
  args: string[],
  options: {
    env?: Record<string, string | undefined>;
    stdinText?: string;
    timeoutMs?: number;
    cwd?: string;
  } = {},
): Promise<CommandOutput> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    };

    const timeoutMs = options.timeoutMs ?? 30_000;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            child.kill("SIGKILL");
            stderr += `\nCommand timed out after ${timeoutMs}ms`;
            finish(124);
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });

    if (options.stdinText !== undefined) {
      child.stdin.end(options.stdinText, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

export interface LarkMention {
  userId: string;
  name: string;
}

export interface LarkMentionInput {
  userId?: string;
  name: string;
}

const SKIP_INLINE_MENTION_NAMES = new Set(["all", "所有人", "here", "everyone"]);

export function extractInlineAtMentionNames(text: string): string[] {
  if (!text || !text.includes("@")) return [];
  // Strip fenced code blocks and inline code spans so code tokens like @Component are ignored
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ");
  const re = /(?:^|[\s([（【{，,。、：:；;！？!?「『“"'/])@([\u4e00-\u9fffA-Za-z0-9._-]{1,24})/g;
  const out: string[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const raw = (match[1] ?? "").replace(/[.,;:!?]+$/, "").trim();
    if (!raw || SKIP_INLINE_MENTION_NAMES.has(raw.toLowerCase())) continue;
    // Skip domain-like tokens (e.g. @example.com)
    if (/^[A-Za-z0-9-]+\.[A-Za-z]{2,}$/.test(raw)) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

export interface ChatMemberRecord {
  userId: string;
  primaryName: string;
  names: string[];
}

export function parseChatChattersResponse(raw: string): {
  members: ChatMemberRecord[];
  nextCursor: string;
} {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { members: [], nextCursor: "" };
  try {
    const parsed = JSON.parse(trimmed) as {
      chatters?: Record<
        string,
        {
          id?: string | number;
          name?: string;
          localizedName?: string;
          enUsName?: string;
          alias?: string;
        }
      >;
      groupNicknames?: Record<string, string>;
      nextCursor?: string;
    };
    const chatters = parsed.chatters ?? {};
    const groupNicknames = parsed.groupNicknames ?? {};
    const members: ChatMemberRecord[] = [];
    for (const [keyId, info] of Object.entries(chatters)) {
      if (!info || typeof info !== "object") continue;
      const uid = String(info.id ?? keyId ?? "").trim();
      if (!/^\d+$/.test(uid)) continue;
      const candidates = [
        groupNicknames[uid],
        info.localizedName,
        info.name,
        info.enUsName,
        info.alias,
      ]
        .map((s) => (typeof s === "string" ? s.trim() : ""))
        .filter((s) => s.length > 0 && s !== uid);
      const uniqueNames = [...new Set(candidates)];
      if (uniqueNames.length === 0) continue;
      const primaryName =
        String(info.localizedName || info.name || info.enUsName || uniqueNames[0] || "").trim();
      members.push({ userId: uid, primaryName, names: uniqueNames });
    }
    const nextCursor = typeof parsed.nextCursor === "string" ? parsed.nextCursor.trim() : "";
    return { members, nextCursor };
  } catch {
    return { members: [], nextCursor: "" };
  }
}

export function matchChatMembersByNames(
  members: ChatMemberRecord[],
  names: string[],
): LarkMention[] {
  if (members.length === 0 || names.length === 0) return [];
  const exactMap = new Map<string, string>();
  const lowerMap = new Map<string, string>();
  for (const m of members) {
    for (const alias of m.names) {
      if (!exactMap.has(alias)) exactMap.set(alias, m.userId);
      const lower = alias.toLowerCase();
      if (!lowerMap.has(lower)) lowerMap.set(lower, m.userId);
    }
  }
  const out: LarkMention[] = [];
  const seenUserIds = new Set<string>();
  for (const rawName of names) {
    const name = rawName.trim();
    if (!name) continue;
    const uid = exactMap.get(name) ?? lowerMap.get(name.toLowerCase());
    if (!uid || seenUserIds.has(uid)) continue;
    seenUserIds.add(uid);
    out.push({ userId: uid, name });
  }
  return out;
}

export async function queryChatMembersForMentions(
  paths: ResolvedPaths,
  region: string,
  chatId: string,
  targetNames: string[],
): Promise<LarkMention[]> {
  const cid = chatId.trim();
  if (!/^\d+$/.test(cid) || targetNames.length === 0 || !existsSync(paths.pythonBin)) {
    return [];
  }
  const allMembers: ChatMemberRecord[] = [];
  const seenMemberIds = new Set<string>();
  const cachedSenders: Array<{ senderId: string; name: string }> = [];
  let cursor = "";
  const maxPages = 3;

  for (let page = 0; page < maxPages; page += 1) {
    const payloadObj: Record<string, unknown> = { chatId: cid, limit: 100 };
    if (cursor) payloadObj.cursor = cursor;
    const res = await runProcess(
      paths.pythonBin,
      ["-m", "larkx.cli", "api", "chats.PullChatChattersRequest", JSON.stringify(payloadObj)],
      {
        cwd: paths.larkxDir,
        timeoutMs: 10_000,
        env: {
          LARKX_HOME: paths.larkxHome,
          LARKX_REGION: region,
        },
      },
    );
    if (res.code !== 0 || !res.stdout) break;
    const parsed = parseChatChattersResponse(res.stdout);
    for (const m of parsed.members) {
      if (seenMemberIds.has(m.userId)) continue;
      seenMemberIds.add(m.userId);
      allMembers.push(m);
      if (m.primaryName) {
        cachedSenders.push({ senderId: m.userId, name: m.primaryName });
      }
    }
    const matchedSoFar = matchChatMembersByNames(allMembers, targetNames);
    if (matchedSoFar.length >= targetNames.length || !parsed.nextCursor || parsed.nextCursor === cursor) {
      break;
    }
    cursor = parsed.nextCursor;
  }

  if (cachedSenders.length > 0) {
    upsertCachedSenders(paths.entityLabelsPath, cachedSenders);
  }
  return matchChatMembersByNames(allMembers, targetNames);
}

export async function resolveInlineMentionsForSend(
  paths: ResolvedPaths,
  region: string,
  chatId: string,
  text: string,
  existingMentions: LarkMentionInput[] = [],
  options?: {
    queryChatMembers?: (
      paths: ResolvedPaths,
      region: string,
      chatId: string,
      targetNames: string[],
    ) => Promise<LarkMention[]>;
  },
): Promise<LarkMention[]> {
  const merged: LarkMention[] = [];
  const seenUserIds = new Set<string>();
  const seenNames = new Set<string>();
  const namesToResolve: string[] = [];
  const seenPendingNames = new Set<string>();

  const queueNameForLookup = (rawName: string) => {
    const name = rawName.trim().replace(/^@+/, "").trim();
    if (!name || seenNames.has(name) || seenPendingNames.has(name)) return;
    seenPendingNames.add(name);
    namesToResolve.push(name);
  };

  for (const m of existingMentions) {
    const uid = (m.userId ?? "").trim();
    const name = (m.name ?? "").trim().replace(/^@+/, "").trim();
    if (!name) continue;
    if (/^\d+$/.test(uid)) {
      if (seenUserIds.has(uid)) continue;
      seenUserIds.add(uid);
      seenNames.add(name);
      merged.push({ userId: uid, name });
    } else {
      // Non-numeric userId (e.g. open_id "ou_...", empty string, undefined):
      // keep the name and resolve it through the multi-tier lookup below.
      queueNameForLookup(name);
    }
  }

  for (const inlineName of extractInlineAtMentionNames(text)) {
    queueNameForLookup(inlineName);
  }

  const pendingNames = namesToResolve.filter((n) => !seenNames.has(n));
  if (pendingNames.length === 0) return merged;

  const localResolved = resolveMentionUsersByNames(paths.dbPath, chatId, pendingNames);
  for (const m of localResolved) {
    if (seenUserIds.has(m.userId)) continue;
    seenUserIds.add(m.userId);
    seenNames.add(m.name);
    merged.push(m);
  }

  const missingAfterDb = pendingNames.filter((n) => !seenNames.has(n));
  if (missingAfterDb.length > 0) {
    const cachedResolved = findCachedSendersByNames(paths.entityLabelsPath, missingAfterDb);
    for (const m of cachedResolved) {
      if (seenUserIds.has(m.userId)) continue;
      seenUserIds.add(m.userId);
      seenNames.add(m.name);
      merged.push(m);
    }
  }

  const missingAfterCache = pendingNames.filter((n) => !seenNames.has(n));
  if (missingAfterCache.length > 0 && /^\d+$/.test(chatId.trim())) {
    const memberFetcher = options?.queryChatMembers ?? queryChatMembersForMentions;
    try {
      const memberResolved = await memberFetcher(paths, region, chatId, missingAfterCache);
      for (const m of memberResolved) {
        if (seenUserIds.has(m.userId)) continue;
        seenUserIds.add(m.userId);
        seenNames.add(m.name);
        merged.push(m);
      }
    } catch {
      // best-effort group member lookup
    }
  }

  const stillMissing = pendingNames.filter((n) => !seenNames.has(n)).slice(0, 3);
  if (stillMissing.length > 0 && existsSync(paths.pythonBin)) {
    for (const name of stillMissing) {
      try {
        const res = await searchLarkOnline(paths, region, name);
        if (!res.ok) continue;
        const parsed = parseLarkOnlineSearchOutput(res.output);
        const cachedChats: Array<{ chatId: string; chatName: string; chatType: ChatType }> = [];
        const cachedSenders: Array<{ senderId: string; name: string }> = [];
        for (const entry of parsed) {
          if (entry.type === "group") {
            cachedChats.push({ chatId: entry.id, chatName: entry.title, chatType: "group" });
          } else if (entry.type === "user") {
            cachedSenders.push({ senderId: entry.id, name: entry.title });
          }
        }
        if (cachedChats.length > 0) upsertCachedChats(paths.entityLabelsPath, cachedChats);
        if (cachedSenders.length > 0) upsertCachedSenders(paths.entityLabelsPath, cachedSenders);

        const exact = parsed.find(
          (e) => e.type === "user" && e.title.trim() === name && /^\d+$/.test(e.id.trim()),
        );
        if (exact && !seenUserIds.has(exact.id.trim())) {
          const uid = exact.id.trim();
          seenUserIds.add(uid);
          seenNames.add(name);
          merged.push({ userId: uid, name });
        }
      } catch {
        // best-effort online lookup
      }
    }
  }

  return merged;
}

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export function parseSentMsgIds(output: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of (output || "").matchAll(/msg_id=([A-Za-z0-9_-]+)/g)) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function parseSentMsgId(output: string): string {
  return parseSentMsgIds(output)[0] ?? "";
}

export function normalizeAttachmentPath(rawPath: string, cwd?: string): string {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) return "";
  let unwrapped = trimmed;
  if (unwrapped.startsWith("file://")) {
    try {
      unwrapped = fileURLToPath(unwrapped);
    } catch {
      unwrapped = unwrapped.replace(/^file:\/\//, "");
    }
  }
  const expanded = expandHome(unwrapped);
  if (path.isAbsolute(expanded)) return expanded;
  const baseDir = cwd?.trim() ? expandHome(cwd.trim()) : "";
  return baseDir ? path.resolve(baseDir, expanded) : path.resolve(expanded);
}

export function normalizeAttachmentPaths(rawPaths?: string[], cwd?: string): string[] {
  if (!rawPaths || rawPaths.length === 0) return [];
  const out: string[] = [];
  for (const item of rawPaths) {
    const resolved = normalizeAttachmentPath(item, cwd);
    if (resolved) out.push(resolved);
  }
  return out;
}

function validateAttachmentFiles(filePaths: string[], kind: "image" | "file"): string | null {
  const label = kind === "image" ? "图片文件" : "文件";
  for (const filePath of filePaths) {
    if (!existsSync(filePath)) {
      return `${label}不存在: ${filePath}`;
    }
    let st;
    try {
      st = statSync(filePath);
    } catch (err) {
      return `无法读取${label}信息 (${filePath}): ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!st.isFile()) {
      return `${label}不是有效文件: ${filePath}`;
    }
    if (st.size <= 0) {
      return `${label}为空无法发送: ${filePath}`;
    }
    if (st.size > MAX_UPLOAD_BYTES) {
      return `${label}超过 100MB 上限: ${filePath}`;
    }
  }
  return null;
}

export function appendAiReplyWatermark(text: string): string {
  if (!text) return text;
  return text.includes(AI_REPLY_WATERMARK) ? text : `${text}${AI_REPLY_WATERMARK}`;
}

export async function sendLarkReply(
  paths: ResolvedPaths,
  region: string,
  input: {
    chatId: string;
    text: string;
    markdown?: boolean;
    images?: string[];
    files?: string[];
    cwd?: string;
    replyMode: ReplyMode;
    anchor?: string;
    quoteMsgId?: string;
    mentions?: LarkMentionInput[];
    aiWatermark?: boolean;
  },
): Promise<{
  ok: boolean;
  output: string;
  msgId: string;
  msgIds?: string[];
  resolvedMentions?: LarkMention[];
}> {
  const normalizedImages = normalizeAttachmentPaths(input.images, input.cwd);
  const normalizedFiles = normalizeAttachmentPaths(input.files, input.cwd);
  const rawText = input.text ?? "";
  const hasText = rawText.trim().length > 0;

  if (!hasText && normalizedImages.length === 0 && normalizedFiles.length === 0) {
    return {
      ok: false,
      output: "没有要发送的内容（正文、图片、文件均为空）",
      msgId: "",
      msgIds: [],
    };
  }

  const imageErr = validateAttachmentFiles(normalizedImages, "image");
  if (imageErr) {
    return { ok: false, output: imageErr, msgId: "", msgIds: [] };
  }
  const fileErr = validateAttachmentFiles(normalizedFiles, "file");
  if (fileErr) {
    return { ok: false, output: fileErr, msgId: "", msgIds: [] };
  }

  const args = ["-m", "larkx.cli", "send", input.chatId];
  const useMarkdown = input.markdown ?? true;
  if (hasText) {
    if (useMarkdown) {
      args.push("-m");
    }
    args.push("-");
  }

  if (input.replyMode === "thread" && input.anchor) {
    args.push("--root", input.anchor);
  } else if (input.replyMode === "quote" && input.quoteMsgId) {
    args.push("--quote", input.quoteMsgId);
  }

  let finalText = rawText;
  let resolvedMentions: LarkMention[] = [];
  if (hasText) {
    resolvedMentions = await resolveInlineMentionsForSend(
      paths,
      region,
      input.chatId,
      finalText,
      input.mentions ?? [],
    );
    const missingPrefixes: string[] = [];
    const seenPrefixNames = new Set<string>();
    const ensurePrefix = (name: string) => {
      if (!name || seenPrefixNames.has(name) || finalText.includes(`@${name}`)) return;
      seenPrefixNames.add(name);
      missingPrefixes.push(`@${name}`);
    };
    for (const m of resolvedMentions) {
      const uid = m.userId.trim();
      const name = m.name.trim();
      args.push("--mention", `${uid}:${name}`);
      ensurePrefix(name);
    }
    for (const m of input.mentions ?? []) {
      const name = (m.name ?? "").trim().replace(/^@+/, "").trim();
      ensurePrefix(name);
    }
    if (missingPrefixes.length > 0) {
      finalText = `${missingPrefixes.join(" ")} ${finalText}`;
    }
    if (input.aiWatermark) {
      finalText = appendAiReplyWatermark(finalText);
    }
  }

  for (const imgPath of normalizedImages) {
    args.push("--image", imgPath);
  }
  for (const filePath of normalizedFiles) {
    args.push("--file", filePath);
  }

  const attachmentCount = normalizedImages.length + normalizedFiles.length;
  const timeoutMs =
    attachmentCount > 0 ? Math.min(180_000, 60_000 + attachmentCount * 30_000) : 30_000;

  const res = await runProcess(paths.pythonBin, args, {
    cwd: paths.larkxDir,
    stdinText: hasText ? finalText : undefined,
    timeoutMs,
    env: {
      LARKX_HOME: paths.larkxHome,
      LARKX_REGION: region,
      LARKX_AGENT: "1",
    },
  });

  if (res.code === 0) {
    const out = res.stdout || "OK";
    const msgIds = parseSentMsgIds(out);
    return { ok: true, output: out, msgId: msgIds[0] ?? "", msgIds, resolvedMentions };
  }
  return {
    ok: false,
    output:
      [res.stdout, res.stderr].filter(Boolean).join("\n") ||
      `lark send exited with code ${res.code}`,
    msgId: "",
    msgIds: [],
    resolvedMentions,
  };
}

export async function forwardLarkMessages(
  paths: ResolvedPaths,
  region: string,
  input: {
    chatId: string;
    msgIds: string[];
    merge?: boolean;
  },
): Promise<{ ok: boolean; output: string; msgId: string; msgIds?: string[] }> {
  const cleanMsgIds = [
    ...new Set((input.msgIds ?? []).map((id) => (id ?? "").trim()).filter(Boolean)),
  ];
  if (cleanMsgIds.length === 0) {
    return { ok: false, output: "missing forwardMsgIds", msgId: "", msgIds: [] };
  }
  const args = ["-m", "larkx.cli", "forward", ...cleanMsgIds, "--to", input.chatId];
  if (input.merge) {
    args.push("--merge");
  }
  const res = await runProcess(paths.pythonBin, args, {
    cwd: paths.larkxDir,
    timeoutMs: 30_000,
    env: {
      LARKX_HOME: paths.larkxHome,
      LARKX_REGION: region,
      LARKX_AGENT: "1",
    },
  });
  if (res.code === 0) {
    const out = res.stdout || "OK";
    const sentIds = parseSentMsgIds(out);
    return { ok: true, output: out, msgId: sentIds[0] ?? "", msgIds: sentIds };
  }
  return {
    ok: false,
    output:
      [res.stdout, res.stderr].filter(Boolean).join("\n") ||
      `lark forward exited with code ${res.code}`,
    msgId: "",
    msgIds: [],
  };
}

export async function recallLarkMessage(
  paths: ResolvedPaths,
  region: string,
  msgId: string,
): Promise<{ ok: boolean; output: string }> {
  const trimmed = msgId.trim();
  if (!trimmed) return { ok: false, output: "missing msgId" };
  const res = await runProcess(paths.pythonBin, ["-m", "larkx.cli", "recall", trimmed], {
    cwd: paths.larkxDir,
    timeoutMs: 15_000,
    env: {
      LARKX_HOME: paths.larkxHome,
      LARKX_REGION: region,
    },
  });
  return {
    ok: res.code === 0,
    output: res.stdout || res.stderr || (res.code === 0 ? "OK" : `exit ${res.code}`),
  };
}

export async function addLarkReaction(
  paths: ResolvedPaths,
  region: string,
  msgId: string,
  reactionType: string = "OK",
): Promise<{ ok: boolean; output: string }> {
  const trimmedMsgId = msgId.trim();
  const trimmedReaction = reactionType.trim() || "OK";
  if (!trimmedMsgId) return { ok: false, output: "missing msgId" };
  const payload = JSON.stringify({
    messageId: trimmedMsgId,
    reactionType: trimmedReaction,
  });
  const res = await runProcess(
    paths.pythonBin,
    ["-m", "larkx.cli", "api", "reactions.PutReactionRequest", payload],
    {
      cwd: paths.larkxDir,
      timeoutMs: 15_000,
      env: {
        LARKX_HOME: paths.larkxHome,
        LARKX_REGION: region,
      },
    },
  );
  return {
    ok: res.code === 0,
    output: res.stdout || res.stderr || (res.code === 0 ? "OK" : `exit ${res.code}`),
  };
}

export async function removeLarkReaction(
  paths: ResolvedPaths,
  region: string,
  msgId: string,
  reactionType: string,
): Promise<{ ok: boolean; output: string }> {
  const trimmedMsgId = msgId.trim();
  const trimmedReaction = reactionType.trim();
  if (!trimmedMsgId || !trimmedReaction) {
    return { ok: false, output: "missing msgId or reactionType" };
  }
  const payload = JSON.stringify({
    messageId: trimmedMsgId,
    reactionType: trimmedReaction,
  });
  const res = await runProcess(
    paths.pythonBin,
    ["-m", "larkx.cli", "api", "reactions.DeleteReactionRequest", payload],
    {
      cwd: paths.larkxDir,
      timeoutMs: 15_000,
      env: {
        LARKX_HOME: paths.larkxHome,
        LARKX_REGION: region,
      },
    },
  );
  return {
    ok: res.code === 0,
    output: res.stdout || res.stderr || (res.code === 0 ? "OK" : `exit ${res.code}`),
  };
}

export interface SelfReactionHit {
  messageId: string;
  reactionType: string;
  userId?: string;
  updateTimeSec?: number;
}

export interface PullSelfReactionsResult {
  ok: boolean;
  byMessageId: Record<string, SelfReactionHit[]>;
  output?: string;
}

export function parsePullReactionsResponse(
  rawText: string,
  myUserId?: string,
): Record<string, SelfReactionHit[]> {
  const byMessageId: Record<string, SelfReactionHit[]> = {};
  const trimmed = (rawText || "").trim();
  if (!trimmed) return byMessageId;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return byMessageId;
  }

  const myUid = myUserId?.trim() || "";
  const seen = new Set<string>();
  const addHit = (hit: SelfReactionHit) => {
    const key = `${hit.messageId}::${hit.reactionType}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!byMessageId[hit.messageId]) byMessageId[hit.messageId] = [];
    byMessageId[hit.messageId].push(hit);
  };

  const selfStatuses = Array.isArray(parsed.selfReactionStatus)
    ? (parsed.selfReactionStatus as Array<Record<string, unknown>>)
    : [];
  for (const entry of selfStatuses) {
    if (!entry || entry.isCancelled === true) continue;
    const messageId = typeof entry.messageId === "string" ? entry.messageId.trim() : "";
    const reactionType = typeof entry.reactionType === "string" ? entry.reactionType.trim() : "";
    const userId = typeof entry.userId === "string" ? entry.userId.trim() : "";
    if (!messageId || !reactionType) continue;
    if (myUid && userId && userId !== myUid) continue;
    const nanoRaw = Number(entry.nanoUpdateTime ?? 0);
    const updateTimeSec = Number.isFinite(nanoRaw) && nanoRaw > 0 ? Math.floor(nanoRaw / 1e9) : undefined;
    addHit({
      messageId,
      reactionType,
      ...(userId ? { userId } : {}),
      ...(updateTimeSec ? { updateTimeSec } : {}),
    });
  }

  // Fallback: inspect messageReactions map for myUserId if selfReactionStatus was absent
  if (myUid && Array.isArray(parsed.messageReactions)) {
    for (const msgEntry of parsed.messageReactions as Array<Record<string, unknown>>) {
      const messageId = typeof msgEntry?.messageId === "string" ? msgEntry.messageId.trim() : "";
      if (!messageId || !Array.isArray(msgEntry.reactions)) continue;
      for (const reaction of msgEntry.reactions as Array<Record<string, unknown>>) {
        const reactionType = typeof reaction?.type === "string" ? reaction.type.trim() : "";
        if (!reactionType) continue;
        // Note: Feishu gateway proto spells this field "udpateTimes"
        const updateTimes =
          (reaction.udpateTimes as Record<string, unknown> | undefined) ??
          (reaction.updateTimes as Record<string, unknown> | undefined);
        const nanoTimes = reaction.nanoUpdateTimes as Record<string, unknown> | undefined;
        const hasMyUser =
          (updateTimes && Object.prototype.hasOwnProperty.call(updateTimes, myUid)) ||
          (nanoTimes && Object.prototype.hasOwnProperty.call(nanoTimes, myUid));
        if (!hasMyUser) continue;
        const secRaw = Number(updateTimes?.[myUid] ?? 0);
        const nanoRaw = Number(nanoTimes?.[myUid] ?? 0);
        const updateTimeSec =
          Number.isFinite(secRaw) && secRaw > 0
            ? Math.floor(secRaw)
            : Number.isFinite(nanoRaw) && nanoRaw > 0
              ? Math.floor(nanoRaw / 1e9)
              : undefined;
        addHit({
          messageId,
          reactionType,
          userId: myUid,
          ...(updateTimeSec ? { updateTimeSec } : {}),
        });
      }
    }
  }

  return byMessageId;
}

export async function pullSelfReactionsForMessages(
  paths: ResolvedPaths,
  region: string,
  messageIds: string[],
  myUserId?: string,
): Promise<PullSelfReactionsResult> {
  const uniqueIds = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    return { ok: true, byMessageId: {} };
  }
  if (!existsSync(paths.pythonBin)) {
    return { ok: false, byMessageId: {}, output: "pythonBin not found" };
  }

  const merged: Record<string, SelfReactionHit[]> = {};
  const chunkSize = 30;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const payload = JSON.stringify({ messageIds: chunk });
    const res = await runProcess(
      paths.pythonBin,
      ["-m", "larkx.cli", "api", "reactions.PullReactionsRequest", payload],
      {
        cwd: paths.larkxDir,
        timeoutMs: 6_000,
        env: {
          LARKX_HOME: paths.larkxHome,
          LARKX_REGION: region,
        },
      },
    );
    if (res.code !== 0) {
      return {
        ok: false,
        byMessageId: merged,
        output: res.stderr || res.stdout || `exit ${res.code}`,
      };
    }
    const parsed = parsePullReactionsResponse(res.stdout, myUserId);
    for (const [mid, hits] of Object.entries(parsed)) {
      if (!merged[mid]) merged[mid] = [];
      merged[mid].push(...hits);
    }
  }

  return { ok: true, byMessageId: merged };
}

export interface DownloadedLarkImage {
  index: number;
  key: string;
  path: string;
  contentType: string;
  bytes: number;
}

export interface DownloadLarkImagesResult {
  ok: boolean;
  msgId: string;
  chatId: string;
  msgType: number;
  images: DownloadedLarkImage[];
  output: string;
}

export async function downloadLarkMessageImages(
  paths: ResolvedPaths,
  region: string,
  input: {
    msgId: string;
    chatId?: string;
    outDir?: string;
  },
): Promise<DownloadLarkImagesResult> {
  const msgId = input.msgId.trim();
  if (!msgId) {
    return { ok: false, msgId: "", chatId: input.chatId?.trim() || "", msgType: 0, images: [], output: "missing msgId" };
  }
  const outDir = input.outDir?.trim() || paths.mediaCacheDir;
  const args = ["-m", "larkx.cli", "download", msgId, "--all", "--json", "-o", outDir];
  const chatId = input.chatId?.trim();
  if (chatId) {
    args.push("--chat", chatId);
  }
  const res = await runProcess(paths.pythonBin, args, {
    cwd: paths.larkxDir,
    timeoutMs: 30_000,
    env: {
      LARKX_HOME: paths.larkxHome,
      LARKX_REGION: region,
    },
  });
  if (res.code !== 0) {
    return {
      ok: false,
      msgId,
      chatId: chatId || "",
      msgType: 0,
      images: [],
      output: res.stderr || res.stdout || `lark download exited with code ${res.code}`,
    };
  }
  try {
    const parsed = JSON.parse(res.stdout) as {
      msgId?: string;
      chatId?: string;
      msgType?: number;
      images?: Array<{
        index?: number;
        key?: string;
        path?: string;
        contentType?: string;
        bytes?: number;
      }>;
    };
    const images: DownloadedLarkImage[] = (parsed.images ?? [])
      .filter((it) => Boolean(it && it.path))
      .map((it, i) => ({
        index: Number(it.index ?? i),
        key: String(it.key ?? ""),
        path: String(it.path ?? ""),
        contentType: String(it.contentType ?? ""),
        bytes: Number(it.bytes ?? 0),
      }));
    return {
      ok: true,
      msgId: String(parsed.msgId || msgId),
      chatId: String(parsed.chatId || chatId || ""),
      msgType: Number(parsed.msgType ?? 0),
      images,
      output: res.stdout,
    };
  } catch {
    return {
      ok: false,
      msgId,
      chatId: chatId || "",
      msgType: 0,
      images: [],
      output: res.stdout || res.stderr || "invalid JSON from lark download",
    };
  }
}

export async function checkLarkAuthOnline(
  paths: ResolvedPaths,
  region: string,
): Promise<{ ok: boolean; authenticated: boolean; output: string }> {
  const res = await runProcess(paths.pythonBin, ["-m", "larkx.cli", "auth", "check"], {
    cwd: paths.larkxDir,
    timeoutMs: 20_000,
    env: {
      LARKX_HOME: paths.larkxHome,
      LARKX_REGION: region,
    },
  });
  const combined = res.stdout || res.stderr || `exit ${res.code}`;
  return {
    ok: res.code === 0,
    authenticated: res.code === 0 && /\bOK\b/i.test(combined),
    output: combined,
  };
}

export interface LarkOnlineSearchEntry {
  type: "user" | "group" | "other";
  id: string;
  title: string;
  summary: string;
}

function stripHighlightTags(raw: string): string {
  return raw.replace(/<\/?h>/gi, "").replace(/\s+/g, " ").trim();
}

export function parseLarkOnlineSearchOutput(raw: string): LarkOnlineSearchEntry[] {
  const trimmed = (raw || "").trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: LarkOnlineSearchEntry[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const id = String(rec.id ?? "").trim();
      if (!id) continue;
      const rawType = String(rec.type ?? "").toLowerCase();
      const type: LarkOnlineSearchEntry["type"] =
        rawType === "user" ? "user" : rawType === "group" ? "group" : "other";
      const title = stripHighlightTags(String(rec.title ?? "")) || id;
      const summary = stripHighlightTags(String(rec.summary ?? ""));
      out.push({ type, id, title, summary });
    }
    return out;
  } catch {
    return [];
  }
}

export async function searchLarkOnline(
  paths: ResolvedPaths,
  region: string,
  query: string,
): Promise<{ ok: boolean; output: string }> {
  const res = await runProcess(paths.pythonBin, ["-m", "larkx.cli", "search", query], {
    cwd: paths.larkxDir,
    timeoutMs: 15_000,
    env: {
      LARKX_HOME: paths.larkxHome,
      LARKX_REGION: region,
    },
  });
  return {
    ok: res.code === 0,
    output: res.stdout || res.stderr || "",
  };
}

export async function resolveP2pChatIdOnline(
  paths: ResolvedPaths,
  region: string,
  userId: string,
): Promise<string | null> {
  const uid = userId.trim();
  if (!/^\d+$/.test(uid)) return null;
  const payload = JSON.stringify({ type: 1, chatterIds: [uid] });
  const res = await runProcess(
    paths.pythonBin,
    ["-m", "larkx.cli", "api", "chats.PutChatRequest", payload],
    {
      cwd: paths.larkxDir,
      timeoutMs: 15_000,
      env: {
        LARKX_HOME: paths.larkxHome,
        LARKX_REGION: region,
      },
    },
  );
  if (res.code !== 0 || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout) as { chat?: { id?: string | number } };
    const cid = parsed.chat?.id !== undefined ? String(parsed.chat.id).trim() : "";
    return cid || null;
  } catch {
    return null;
  }
}

export async function queryBotStatusBatch(
  paths: ResolvedPaths,
  region: string,
  userIds: string[],
): Promise<Record<string, boolean>> {
  const uniqueIds = [...new Set(userIds.map((u) => u.trim()).filter((u) => /^\d+$/.test(u)))];
  if (uniqueIds.length === 0) return {};

  const out: Record<string, boolean> = {};
  for (let i = 0; i < uniqueIds.length; i += 20) {
    const chunk = uniqueIds.slice(i, i + 20);
    const payload = JSON.stringify({ chatterIds: chunk });
    const res = await runProcess(
      paths.pythonBin,
      ["-m", "larkx.cli", "api", "chatters.PullChattersByIdsRequest", payload],
      {
        cwd: paths.larkxDir,
        timeoutMs: 15_000,
        env: {
          LARKX_HOME: paths.larkxHome,
          LARKX_REGION: region,
        },
      },
    );
    if (res.code !== 0 || !res.stdout) continue;
    try {
      const parsed = JSON.parse(res.stdout) as {
        chatters?: Record<
          string,
          {
            type?: number | string;
            name?: string;
            localizedName?: string;
            enUsName?: string;
            botConfig?: { withBotTag?: string };
          }
        >;
      };
      const chatters = parsed.chatters ?? {};
      const senderUpdates: Array<{ senderId: string; name: string }> = [];
      for (const uid of chunk) {
        const info = chatters[uid];
        if (!info) continue;
        const isBot =
          info.type === 2 ||
          info.type === 3 ||
          info.type === "BOT" ||
          info.type === "AI" ||
          Boolean(info.botConfig?.withBotTag);
        out[uid] = isBot;
        const name = String(info.localizedName || info.name || info.enUsName || "").trim();
        if (name && name !== uid) {
          senderUpdates.push({ senderId: uid, name });
        }
      }
      if (senderUpdates.length > 0) {
        upsertCachedSenders(paths.entityLabelsPath, senderUpdates);
      }
    } catch {
      // Ignore parse error; fallback heuristic will still protect
    }
  }
  return out;
}

export async function queryChatMetaBatch(
  paths: ResolvedPaths,
  region: string,
  chatIds: string[],
): Promise<Record<string, { chatName: string; chatType: ChatType }>> {
  const uniqueIds = [...new Set(chatIds.map((c) => c.trim()).filter((c) => /^\d+$/.test(c)))];
  if (uniqueIds.length === 0) return {};

  const out: Record<string, { chatName: string; chatType: ChatType }> = {};
  for (let i = 0; i < uniqueIds.length; i += 20) {
    const chunk = uniqueIds.slice(i, i + 20);
    const payload = JSON.stringify({ chatIds: chunk });
    const res = await runProcess(
      paths.pythonBin,
      ["-m", "larkx.cli", "api", "chats.PullChatsByIdsRequest", payload],
      {
        cwd: paths.larkxDir,
        timeoutMs: 15_000,
        env: {
          LARKX_HOME: paths.larkxHome,
          LARKX_REGION: region,
        },
      },
    );
    if (res.code !== 0 || !res.stdout) continue;
    try {
      const parsed = JSON.parse(res.stdout) as {
        chats?: Record<
          string,
          {
            name?: string;
            type?: number | string;
            chatMode?: number | string;
          }
        >;
      };
      const chats = parsed.chats ?? {};
      for (const cid of chunk) {
        const info = chats[cid];
        if (!info) continue;
        const name = String(info.name ?? "").trim();
        if (!name || name === cid) continue;
        let chatType: ChatType = "unknown";
        if (info.chatMode === 2 || info.chatMode === "THREAD_V2" || info.type === 3 || info.type === "TOPIC_GROUP") {
          chatType = "topic_group";
        } else if (info.type === 2 || info.type === "GROUP") {
          chatType = "group";
        } else if (info.type === 1 || info.type === "P2P") {
          chatType = "p2p";
        }
        out[cid] = { chatName: name, chatType };
      }
    } catch {
      // Ignore parse error; caller will fall back to chatId
    }
  }
  return out;
}

export async function querySenderNamesBatch(
  paths: ResolvedPaths,
  region: string,
  userIds: string[],
): Promise<Record<string, string>> {
  const uniqueIds = [...new Set(userIds.map((u) => u.trim()).filter((u) => /^\d+$/.test(u)))];
  if (uniqueIds.length === 0) return {};

  const out: Record<string, string> = {};
  for (let i = 0; i < uniqueIds.length; i += 20) {
    const chunk = uniqueIds.slice(i, i + 20);
    const payload = JSON.stringify({ chatterIds: chunk });
    const res = await runProcess(
      paths.pythonBin,
      ["-m", "larkx.cli", "api", "chatters.PullChattersByIdsRequest", payload],
      {
        cwd: paths.larkxDir,
        timeoutMs: 15_000,
        env: {
          LARKX_HOME: paths.larkxHome,
          LARKX_REGION: region,
        },
      },
    );
    if (res.code !== 0 || !res.stdout) continue;
    try {
      const parsed = JSON.parse(res.stdout) as {
        chatters?: Record<
          string,
          {
            name?: string;
            localizedName?: string;
            enUsName?: string;
          }
        >;
      };
      const chatters = parsed.chatters ?? {};
      for (const uid of chunk) {
        const info = chatters[uid];
        if (!info) continue;
        const name = String(info.localizedName || info.name || info.enUsName || "").trim();
        if (name && name !== uid) {
          out[uid] = name;
        }
      }
    } catch {
      // Ignore parse error
    }
  }
  return out;
}

export async function createAgentAndSendViaCli(
  paths: ResolvedPaths,
  options: {
    title: string;
    provider: string;
    cwd: string;
    chatId: string;
    prompt: string;
    modeId?: string;
    thinkingOptionId?: string;
  },
): Promise<{ ok: boolean; agentId: string | null; output: string }> {
  const args = [
    "agent",
    "run",
    "--no-wait",
    "--json",
    "--title",
    options.title,
    "--provider",
    options.provider,
    "--cwd",
    options.cwd,
    ...(options.modeId ? ["--mode", options.modeId] : []),
    ...(options.thinkingOptionId ? ["--thinking", options.thinkingOptionId] : []),
    "--label",
    "lark-inbox/assistant=true",
    "--label",
    `lark-inbox/chat-id=${options.chatId}`,
    options.prompt,
  ];
  if (process.env.PASEO_HOME) {
    args.unshift("--home", process.env.PASEO_HOME);
  }
  const res = await runProcess(paths.paseoBin, args, {
    timeoutMs: 30_000,
  });
  if (res.code !== 0) {
    return {
      ok: false,
      agentId: null,
      output: res.stderr || res.stdout || `paseo agent run exited with code ${res.code}`,
    };
  }
  try {
    const parsed = JSON.parse(res.stdout) as { id?: string; agentId?: string };
    const id = parsed.agentId || parsed.id || null;
    return { ok: true, agentId: id, output: res.stdout };
  } catch {
    return { ok: true, agentId: null, output: res.stdout };
  }
}

export async function dispatchPromptToAgent(
  paths: ResolvedPaths,
  agentId: string,
  prompt: string,
): Promise<{ ok: boolean; output: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-lark-prompt-"));
  const promptFile = path.join(dir, "prompt.md");
  try {
    await writeFile(promptFile, prompt, "utf8");
    const args = ["agent", "send", agentId, "--prompt-file", promptFile, "--behavior", "queue", "--no-wait"];
    if (process.env.PASEO_HOME) {
      args.unshift("--home", process.env.PASEO_HOME);
    }
    const res = await runProcess(paths.paseoBin, args, {
      timeoutMs: 30_000,
    });
    if (res.code === 0) {
      return { ok: true, output: res.stdout || "queued" };
    }
    return {
      ok: false,
      output: res.stderr || res.stdout || `paseo agent send exited with code ${res.code}`,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function stopAgentViaCli(
  paths: ResolvedPaths,
  agentId: string,
): Promise<{ ok: boolean; output: string }> {
  const trimmed = agentId.trim();
  if (!trimmed) return { ok: false, output: "empty agentId" };
  const args = ["agent", "stop", trimmed];
  if (process.env.PASEO_HOME) {
    args.unshift("--home", process.env.PASEO_HOME);
  }
  const res = await runProcess(paths.paseoBin, args, {
    timeoutMs: 10_000,
  });
  if (res.code === 0) {
    return { ok: true, output: res.stdout || "stopped" };
  }
  return {
    ok: false,
    output: res.stderr || res.stdout || `paseo agent stop exited with code ${res.code}`,
  };
}

const FETCH_MESSAGES_BY_IDS_PY = [
  "import base64, json, sys",
  "from larkx.auth import LarkAuth",
  "from larkx.client import LarkClient",
  "from larkx.proto import decoders",
  "ids = [str(x).strip() for x in json.loads(sys.argv[1]) if str(x).strip()]",
  "if not ids:",
  "    print('{}')",
  "    raise SystemExit(0)",
  "client = LarkClient(LarkAuth())",
  "resp = client.api('messages.PullMessagesByIdsRequest', {'messageIds': ids}) or {}",
  "msgs = resp.get('messages') or {}",
  "chatters = resp.get('chatters') or {}",
  "out = {}",
  "for mid in ids:",
  "    m = msgs.get(mid)",
  "    if not m:",
  "        continue",
  "    raw = m.get('content')",
  "    if isinstance(raw, str):",
  "        try:",
  "            raw = base64.b64decode(raw)",
  "        except Exception:",
  "            raw = b''",
  "    mtype = decoders.enum_to_int(m.get('type', 4))",
  "    summary, data = ('', {})",
  "    if isinstance(raw, (bytes, bytearray)) and raw:",
  "        summary, data = decoders.decode_message_content(mtype, bytes(raw))",
  "    hdr = (data or {}).get('cardHeader') or {}",
  "    from_id = str(m.get('fromId') or '')",
  "    ch = chatters.get(from_id) or {}",
  "    sender_name = str(ch.get('localizedName') or ch.get('name') or ch.get('enUsName') or '')",
  "    out[mid] = {",
  "        'senderId': from_id,",
  "        'senderName': sender_name,",
  "        'createTime': int(m.get('createTime') or 0),",
  "        'msgType': mtype,",
  "        'parentId': str(m.get('parentId') or ''),",
  "        'anchor': str(m.get('threadId') or m.get('rootId') or ''),",
  "        'content': summary or '',",
  "        'title': str(hdr.get('title') or hdr.get('mainTitle') or ''),",
  "        'cardDesc': str((data or {}).get('cardDesc') or ''),",
  "        'jsonCard': str((data or {}).get('jsonCard') or ''),",
  "    }",
  "print(json.dumps(out, ensure_ascii=False))",
].join("\n");

/**
 * Batch-fetches messages by ID from Feishu via PullMessagesByIdsRequest (read-only),
 * e.g. when a quoted parent message is older than the local SQLite history.
 */
export async function fetchMessagesByIds(
  paths: ResolvedPaths,
  region: string,
  msgIds: string[],
  options?: { myUserId?: string },
): Promise<Map<string, QuotedMessageSummary>> {
  const uniqueIds = [...new Set(msgIds.map((id) => id.trim()).filter((id) => /^\d+$/.test(id)))];
  const result = new Map<string, QuotedMessageSummary>();
  if (uniqueIds.length === 0 || !existsSync(paths.pythonBin)) return result;

  const myUserId = options?.myUserId?.trim() || "";
  for (let i = 0; i < uniqueIds.length; i += 20) {
    const chunk = uniqueIds.slice(i, i + 20);
    const res = await runProcess(
      paths.pythonBin,
      ["-c", FETCH_MESSAGES_BY_IDS_PY, JSON.stringify(chunk)],
      {
        cwd: paths.larkxDir,
        timeoutMs: 12_000,
        env: {
          LARKX_HOME: paths.larkxHome,
          LARKX_REGION: region,
        },
      },
    );
    if (res.code !== 0 || !res.stdout) continue;
    try {
      const parsed = JSON.parse(res.stdout) as Record<
        string,
        {
          senderId?: string;
          senderName?: string;
          createTime?: number;
          msgType?: number;
          parentId?: string;
          anchor?: string;
          content?: string;
          title?: string;
          cardDesc?: string;
          jsonCard?: string;
        }
      >;
      if (!parsed || typeof parsed !== "object") continue;
      for (const [mid, item] of Object.entries(parsed)) {
        if (!item || typeof item !== "object") continue;
        const jsonCard = typeof item.jsonCard === "string" ? item.jsonCard : "";
        const extracted = jsonCard
          ? extractCardTextFromJsonCard(jsonCard, {
              title: item.title,
              cardDesc: item.cardDesc,
            })
          : null;
        const finalContent =
          extracted || (typeof item.content === "string" ? item.content.trim() : "");
        const senderId = String(item.senderId ?? "").trim();
        const senderName = String(item.senderName ?? "").trim();
        const parentId = String(item.parentId ?? "").trim();
        result.set(mid, {
          msgId: mid,
          senderId,
          senderName,
          direction: myUserId && senderId === myUserId ? "out" : "in",
          content: finalContent,
          createTime: Number(item.createTime ?? 0),
          anchor: String(item.anchor ?? ""),
          ...(parentId ? { parentId } : {}),
          ...(item.msgType ? { msgType: Number(item.msgType) } : {}),
        });
      }
    } catch {
      // Ignore malformed stdout and keep best-effort local fallback
    }
  }
  return result;
}

const HYDRATE_CARDS_PY = [
  "import base64, json, sys",
  "from larkx.auth import LarkAuth",
  "from larkx.client import LarkClient",
  "from larkx.proto import decoders",
  "ids = [str(x).strip() for x in json.loads(sys.argv[1]) if str(x).strip()]",
  "if not ids:",
  "    print('{}')",
  "    raise SystemExit(0)",
  "client = LarkClient(LarkAuth())",
  "resp = client.api('messages.PullMessagesByIdsRequest', {'messageIds': ids}) or {}",
  "msgs = resp.get('messages') or {}",
  "out = {}",
  "for mid in ids:",
  "    m = msgs.get(mid)",
  "    if not m:",
  "        continue",
  "    raw = m.get('content')",
  "    if isinstance(raw, str):",
  "        try:",
  "            raw = base64.b64decode(raw)",
  "        except Exception:",
  "            raw = b''",
  "    if not isinstance(raw, (bytes, bytearray)) or not raw:",
  "        continue",
  "    mtype = decoders.enum_to_int(m.get('type', 14))",
  "    summary, data = decoders.decode_message_content(mtype, bytes(raw))",
  "    hdr = (data or {}).get('cardHeader') or {}",
  "    out[mid] = {",
  "        'content': summary or '',",
  "        'title': str(hdr.get('title') or hdr.get('mainTitle') or ''),",
  "        'cardDesc': str((data or {}).get('cardDesc') or ''),",
  "        'jsonCard': str((data or {}).get('jsonCard') or ''),",
  "    }",
  "print(json.dumps(out, ensure_ascii=False))",
].join("\n");

/**
 * Batch-fetches full CardContent payloads from Feishu via PullMessagesByIdsRequest (read-only)
 * for historical SQLite rows whose local content/content_data was truncated or missing jsonCard.
 */
export async function fetchFullCardMessagesByIds(
  paths: ResolvedPaths,
  region: string,
  msgIds: string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(msgIds.map((id) => id.trim()).filter((id) => /^\d+$/.test(id)))];
  const result = new Map<string, string>();
  if (uniqueIds.length === 0 || !existsSync(paths.pythonBin)) return result;

  for (let i = 0; i < uniqueIds.length; i += 20) {
    const chunk = uniqueIds.slice(i, i + 20);
    const res = await runProcess(
      paths.pythonBin,
      ["-c", HYDRATE_CARDS_PY, JSON.stringify(chunk)],
      {
        cwd: paths.larkxDir,
        timeoutMs: 15_000,
        env: {
          LARKX_HOME: paths.larkxHome,
          LARKX_REGION: region,
        },
      },
    );
    if (res.code !== 0 || !res.stdout) continue;
    try {
      const parsed = JSON.parse(res.stdout) as Record<
        string,
        { content?: string; title?: string; cardDesc?: string; jsonCard?: string }
      >;
      if (!parsed || typeof parsed !== "object") continue;
      for (const [mid, item] of Object.entries(parsed)) {
        if (!item || typeof item !== "object") continue;
        const jsonCard = typeof item.jsonCard === "string" ? item.jsonCard : "";
        const extracted = jsonCard
          ? extractCardTextFromJsonCard(jsonCard, {
              title: item.title,
              cardDesc: item.cardDesc,
            })
          : null;
        const finalContent = extracted || (typeof item.content === "string" ? item.content.trim() : "");
        if (finalContent) {
          result.set(mid, finalContent);
        }
      }
    } catch {
      // Ignore malformed stdout and keep best-effort local fallback
    }
  }
  return result;
}
