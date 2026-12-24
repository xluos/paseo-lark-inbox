export type FeishuPromptKind = "handoff" | "inquiry";

export interface FeishuPromptEnvelope {
  kind: FeishuPromptKind;
  tagName: "feishu_messages" | "feishu_inquiry_replies";
  chatId: string;
  anchor: string;
  messageBlocks: string[];
  envelopeStart: number;
  envelopeEnd: number;
}

const ENVELOPE_RE =
  /<(feishu_messages|feishu_inquiry_replies)\b[^>]*>([\s\S]*?)<\/\1>/;
const MESSAGE_BLOCK_RE = /[ \t]*<feishu_message>[\s\S]*?<\/feishu_message>/g;
const CHAT_ATTRS_RE = /<chat\b([^>]*?)\/?>/;
const MSG_ID_RE = /<msg_id>([\s\S]*?)<\/msg_id>/;
const UNIX_TS_RE = /<timestamp\b[^>]*\bunix="(\d+)"[^>]*>/;

function unescapeXmlAttr(val: string): string {
  return val
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function readXmlAttr(attrs: string, name: string): string {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? unescapeXmlAttr(m[1]) : "";
}

export function isExternalFeishuHandoffPrompt(text: string): boolean {
  return /<feishu_messages\b/.test(text || "");
}

export function parseFeishuPromptEnvelope(text: string): FeishuPromptEnvelope | null {
  if (!text) return null;
  const match = ENVELOPE_RE.exec(text);
  if (!match) return null;

  const tagName = match[1] as "feishu_messages" | "feishu_inquiry_replies";
  const inner = match[2] ?? "";
  const messageBlocks = [...inner.matchAll(MESSAGE_BLOCK_RE)].map((m) => m[0]);
  if (messageBlocks.length === 0) return null;

  const chatMatch = CHAT_ATTRS_RE.exec(messageBlocks[0]);
  if (!chatMatch) return null;
  const chatId = readXmlAttr(chatMatch[1], "id").trim();
  if (!chatId) return null;
  const anchor = readXmlAttr(chatMatch[1], "anchor").trim();

  return {
    kind: tagName === "feishu_messages" ? "handoff" : "inquiry",
    tagName,
    chatId,
    anchor,
    messageBlocks,
    envelopeStart: match.index,
    envelopeEnd: match.index + match[0].length,
  };
}

export function canCoalesceQueuedPrompt(
  queuedText: string,
  incomingEnvelope: FeishuPromptEnvelope,
): boolean {
  const queued = parseFeishuPromptEnvelope(queuedText);
  if (!queued) return false;
  return (
    queued.kind === incomingEnvelope.kind &&
    queued.chatId === incomingEnvelope.chatId &&
    queued.anchor === incomingEnvelope.anchor
  );
}

interface ParsedMessageEntry {
  block: string;
  msgId: string;
  unixTs: number;
  order: number;
}

function parseMessageEntry(block: string, order: number): ParsedMessageEntry {
  const msgId = MSG_ID_RE.exec(block)?.[1]?.trim() ?? "";
  const tsRaw = UNIX_TS_RE.exec(block)?.[1];
  const unixTs = tsRaw ? Number(tsRaw) : 0;
  return {
    block,
    msgId,
    unixTs: Number.isFinite(unixTs) ? unixTs : 0,
    order,
  };
}

export function coalesceFeishuPrompts(
  queuedTexts: string[],
  incomingPrompt: string,
): { mergedPrompt: string; coalescedCount: number; totalMessages: number } {
  const incoming = parseFeishuPromptEnvelope(incomingPrompt);
  if (!incoming || queuedTexts.length === 0) {
    return {
      mergedPrompt: incomingPrompt,
      coalescedCount: 0,
      totalMessages: incoming?.messageBlocks.length ?? 0,
    };
  }

  const allBlocks: string[] = [];
  let coalescedCount = 0;
  for (const qt of queuedTexts) {
    const parsed = parseFeishuPromptEnvelope(qt);
    if (
      !parsed ||
      parsed.kind !== incoming.kind ||
      parsed.chatId !== incoming.chatId ||
      parsed.anchor !== incoming.anchor
    ) {
      continue;
    }
    allBlocks.push(...parsed.messageBlocks);
    coalescedCount += 1;
  }

  if (coalescedCount === 0) {
    return {
      mergedPrompt: incomingPrompt,
      coalescedCount: 0,
      totalMessages: incoming.messageBlocks.length,
    };
  }

  allBlocks.push(...incoming.messageBlocks);

  // Deduplicate by msg_id (preserving earliest slot order if repeated, keeping latest block content)
  const deduped: ParsedMessageEntry[] = [];
  const indexByMsgId = new Map<string, number>();
  for (let i = 0; i < allBlocks.length; i += 1) {
    const entry = parseMessageEntry(allBlocks[i], i);
    if (entry.msgId && indexByMsgId.has(entry.msgId)) {
      const idx = indexByMsgId.get(entry.msgId)!;
      deduped[idx] = { ...entry, order: deduped[idx].order };
    } else {
      if (entry.msgId) indexByMsgId.set(entry.msgId, deduped.length);
      deduped.push(entry);
    }
  }

  // Sort chronologically when unix timestamps are present
  deduped.sort((a, b) => {
    if (a.unixTs > 0 && b.unixTs > 0 && a.unixTs !== b.unixTs) {
      return a.unixTs - b.unixTs;
    }
    return a.order - b.order;
  });

  const mergedBlocks = deduped.map((e) => e.block);
  const replacementEnvelope = `<${incoming.tagName} count="${mergedBlocks.length}">\n${mergedBlocks.join("\n")}\n</${incoming.tagName}>`;

  let prefix = incomingPrompt.slice(0, incoming.envelopeStart);
  const suffix = incomingPrompt.slice(incoming.envelopeEnd);

  if (incoming.kind === "handoff" && mergedBlocks.length > 1) {
    const multiHeader = `收到同一个飞书会话/话题连续发来的 ${mergedBlocks.length} 条新消息（按时间顺序排列），请合并起草一条完整回复并提交到「飞书收件箱」：`;
    prefix = prefix
      .replace(
        "收到一条新的飞书消息，请结合上下文起草回复并提交到「飞书收件箱」待主人确认：",
        multiHeader,
      )
      .replace(
        /收到同一个飞书会话\/话题连续发来的 \d+ 条新消息（按时间顺序排列），请合并起草一条完整回复并提交到「飞书收件箱」：/,
        multiHeader,
      );
  }

  return {
    mergedPrompt: `${prefix}${replacementEnvelope}${suffix}`,
    coalescedCount,
    totalMessages: mergedBlocks.length,
  };
}
