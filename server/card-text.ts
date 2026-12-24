const CARD_SKIP_TAGS = new Set([
  "fallback_text",
  "standard_icon",
  "ud_icon",
  "custom_icon",
  "select_static",
  "img_combination",
]);

const RAW_CARD_JSON_RE = /\{"(?:body|newBody|header|elements|config|schema)"\s*:/;
const UPGRADE_PLACEHOLDER_RE = /请升级至最新版本客户端|Upgrade to the latest app version/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pickCardUrl(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (isRecord(value)) {
    for (const key of ["url", "pcURL", "pc_url", "androidURL", "iosURL"]) {
      const v = value[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return "";
}

function renderCardInline(nodes: unknown): string {
  if (!Array.isArray(nodes)) return "";
  return nodes.map((n) => renderCardNode(n, true)).join("");
}

function renderCardBlocks(nodes: unknown): string {
  if (!Array.isArray(nodes)) return "";
  const out: string[] = [];
  for (const n of nodes) {
    const t = renderCardNode(n, false).trim();
    if (t) out.push(t);
  }
  return out.join("\n");
}

function renderCardNode(node: unknown, inline = false): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) {
    return inline ? renderCardInline(node) : renderCardBlocks(node);
  }
  if (!isRecord(node)) return "";

  const tag = typeof node.tag === "string" ? node.tag.trim() : "";
  const prop = isRecord(node.property) ? node.property : {};

  if (CARD_SKIP_TAGS.has(tag)) return "";
  if (tag === "br") return "\n";
  if (tag === "hr") return "\n---\n";

  if (tag === "plain_text" || tag === "lark_md") {
    if (Array.isArray(prop.elements) && prop.elements.length > 0) {
      return renderCardInline(prop.elements);
    }
    return String(prop.content ?? node.content ?? "");
  }

  if (tag === "code_span") {
    const c = String(prop.content ?? node.content ?? "");
    return c ? `\`${c}\`` : "";
  }

  if (tag === "link") {
    const label =
      String(prop.content ?? "").trim() ||
      renderCardInline(prop.elements).trim();
    const url = pickCardUrl(prop.url ?? node.url);
    if (label && url && label !== url) return `[${label}](${url})`;
    return label || url;
  }

  if (tag === "at") {
    const name = String(prop.name ?? prop.content ?? prop.userID ?? "").trim();
    return name ? `@${name}` : "";
  }

  if (tag === "at_all") return "@所有人";

  if (tag === "person_v1") {
    const name = String(prop.name ?? prop.userID ?? "").trim();
    return name ? `@${name}` : "";
  }

  if (tag === "emoji") {
    const key = String(prop.key ?? "").trim();
    return key ? `[${key}]` : "";
  }

  if (tag === "img") {
    const alt = renderCardNode(prop.alt, true).trim();
    return alt ? `[图片: ${alt}]` : "";
  }

  if (tag === "text_tag") {
    const t = renderCardNode(prop.text, true).trim();
    return t ? `[${t}]` : "";
  }

  if (tag === "heading") {
    const rawLevel = Number(prop.level ?? 2);
    const level = Number.isFinite(rawLevel) ? Math.max(1, Math.min(6, Math.trunc(rawLevel))) : 2;
    const t = renderCardInline(prop.elements).trim();
    if (!t) return "";
    return inline ? `\n${"#".repeat(level)} ${t}\n` : `${"#".repeat(level)} ${t}`;
  }

  if (tag === "markdown" || tag === "markdown_v1") {
    if (Array.isArray(prop.elements) && prop.elements.length > 0) {
      return renderCardInline(prop.elements);
    }
    if (prop.content || node.content) {
      return String(prop.content ?? node.content ?? "");
    }
    if (node.fallback) {
      return renderCardNode(node.fallback, inline);
    }
    return "";
  }

  if (tag === "blockquote") {
    const inner = renderCardInline(prop.elements).trim();
    if (!inner) return "";
    const out = inner
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    return inline ? `\n${out}\n` : out;
  }

  if (tag === "list") {
    const items = Array.isArray(prop.items) ? prop.items : [];
    const lines: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!isRecord(item)) continue;
      const rawLevel = Number(item.level ?? 0);
      const level = Number.isFinite(rawLevel) ? Math.max(0, Math.trunc(rawLevel)) : 0;
      const prefix = String(item.type ?? "ul") === "ol" ? `${i + 1}. ` : "- ";
      const body = renderCardInline(item.elements).trim();
      if (body) lines.push(`${"  ".repeat(level)}${prefix}${body}`);
    }
    const out = lines.join("\n");
    return out && inline ? `\n${out}\n` : out;
  }

  if (tag === "code_block") {
    const contents = Array.isArray(prop.contents) ? prop.contents : [];
    const lines: string[] = [];
    for (const lineObj of contents) {
      if (isRecord(lineObj) && Array.isArray(lineObj.contents)) {
        lines.push(
          lineObj.contents
            .map((seg) => (isRecord(seg) ? String(seg.content ?? "") : ""))
            .join(""),
        );
      } else if (typeof lineObj === "string") {
        lines.push(lineObj);
      }
    }
    const code = lines.join("").replace(/\n+$/, "");
    if (!code) return "";
    return inline ? `\n\`\`\`\n${code}\n\`\`\`\n` : `\`\`\`\n${code}\n\`\`\``;
  }

  if (tag === "div") {
    const parts: string[] = [];
    const t = renderCardNode(prop.text ?? node.text, false).trim();
    if (t) parts.push(t);
    const fields = Array.isArray(prop.fields)
      ? prop.fields
      : Array.isArray(node.fields)
        ? node.fields
        : [];
    for (const f of fields) {
      if (isRecord(f)) {
        const ft = renderCardNode(f.text, false).trim();
        if (ft) parts.push(ft);
      }
    }
    if (Array.isArray(prop.elements) && prop.elements.length > 0) {
      const et = renderCardBlocks(prop.elements).trim();
      if (et) parts.push(et);
    }
    if (prop.extra) {
      const xt = renderCardNode(prop.extra, true).trim();
      if (xt) parts.push(xt);
    }
    return parts.join("\n");
  }

  if (tag === "note") {
    const elems = Array.isArray(prop.elements)
      ? prop.elements
      : Array.isArray(node.elements)
        ? node.elements
        : [];
    return elems
      .map((e) => renderCardNode(e, true).trim())
      .filter(Boolean)
      .join(" ");
  }

  if (tag === "column_set") {
    const columns = Array.isArray(prop.columns) ? prop.columns : [];
    return columns
      .map((col) => renderCardNode(col, false).trim())
      .filter(Boolean)
      .join("\n");
  }

  if (tag === "column") {
    return renderCardBlocks(prop.elements ?? node.elements);
  }

  if (tag === "collapsible_panel") {
    const parts: string[] = [];
    if (isRecord(prop.header)) {
      const ht = renderCardNode(prop.header.title, true).trim();
      if (ht) parts.push(`### ${ht}`);
    }
    const body = renderCardBlocks(prop.elements);
    if (body) parts.push(body);
    return parts.join("\n");
  }

  if (tag === "table") {
    const cols = Array.isArray(prop.columns) ? prop.columns.filter(isRecord) : [];
    const colNames = cols.map((c) => String(c.name ?? ""));
    const headersRow = cols.map((c) =>
      String(c.displayName ?? c.name ?? "").replace(/\n/g, " ").trim(),
    );
    const lines: string[] = [];
    if (headersRow.length > 0) {
      lines.push(`| ${headersRow.join(" | ")} |`);
      lines.push(`| ${headersRow.map(() => "---").join(" | ")} |`);
    }
    const rows = Array.isArray(prop.rows) ? prop.rows : [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const vals = colNames.map((cname) => {
        const cell = row[cname];
        const rendered =
          isRecord(cell) && "data" in cell
            ? renderCardNode(cell.data, true)
            : renderCardNode(cell, true);
        return rendered.replace(/\n/g, " ").trim();
      });
      if (vals.some(Boolean)) {
        lines.push(`| ${vals.join(" | ")} |`);
      }
    }
    return lines.join("\n");
  }

  if (tag === "button") {
    const label = renderCardNode(prop.text ?? node.text, true).trim();
    let url = "";
    const actions = Array.isArray(prop.actions) ? prop.actions : [];
    for (const act of actions) {
      if (isRecord(act) && act.type === "open_url") {
        url = pickCardUrl(act.action);
        if (url) break;
      }
    }
    if (!url) url = pickCardUrl(prop.url ?? node.url);
    if (label && url) return `[${label}](${url})`;
    return label ? `[${label}]` : "";
  }

  if (tag === "action") {
    const acts = Array.isArray(prop.actions)
      ? prop.actions
      : Array.isArray(node.actions)
        ? node.actions
        : [];
    return acts
      .map((a) => renderCardNode(a, true).trim())
      .filter(Boolean)
      .join(" | ");
  }

  if (tag === "input") {
    const val = String(prop.defaultValue ?? "").trim();
    if (val) return val;
    const ph = renderCardNode(prop.placeholder, true).trim();
    return ph ? `[输入: ${ph}]` : "";
  }

  if (tag === "body" || tag === "interactive_container" || tag === "form") {
    return renderCardBlocks(prop.elements ?? node.elements);
  }

  if (tag === "card_header") {
    const parts: string[] = [];
    const title = renderCardNode(prop.title ?? node.title, true).trim();
    if (title) parts.push(title);
    const subtitle = renderCardNode(prop.subtitle ?? node.subtitle, true).trim();
    if (subtitle) parts.push(subtitle);
    const tags = Array.isArray(prop.textTagList)
      ? prop.textTagList.map((t) => renderCardNode(t, true).trim()).filter(Boolean)
      : [];
    if (tags.length > 0) parts.push(tags.join(" "));
    return parts.join(" ");
  }

  const fallbackParts: string[] = [];
  if (Array.isArray(prop.elements) || Array.isArray(node.elements)) {
    const et = renderCardBlocks(prop.elements ?? node.elements).trim();
    if (et) fallbackParts.push(et);
  } else if (prop.text !== undefined || node.text !== undefined) {
    const tt = renderCardNode(prop.text ?? node.text, inline).trim();
    if (tt) fallbackParts.push(tt);
  } else if (prop.content !== undefined || node.content !== undefined) {
    fallbackParts.push(String(prop.content ?? node.content ?? ""));
  }
  return fallbackParts.join("\n");
}

function normalizeCardText(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").map((l) => l.trimEnd());
  const cleaned: string[] = [];
  let prevHr = false;
  for (const line of lines) {
    if (line.trim() === "---") {
      if (prevHr) continue;
      prevHr = true;
      cleaned.push("---");
    } else {
      if (line.trim()) prevHr = false;
      cleaned.push(line);
    }
  }
  return cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function extractCardTextFromJsonCard(
  jsonCardRaw: string,
  meta?: { title?: string; cardDesc?: string },
): string | null {
  const trimmed = (jsonCardRaw || "").trim();
  if (!trimmed) return null;
  let card: unknown;
  try {
    card = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(card)) return null;

  const hdrText = isRecord(card.header) ? renderCardNode(card.header, false).trim() : "";
  const title = hdrText || (meta?.title ?? "").trim();
  const cardDesc = (meta?.cardDesc ?? "").trim();

  // Schema 2.0 cards put real content in newBody; body is only the legacy upgrade placeholder.
  const bodyNode = isRecord(card.newBody) ? card.newBody : isRecord(card.body) ? card.body : null;
  let bodyText = "";
  if (bodyNode) {
    bodyText = renderCardNode(bodyNode, false).trim();
  } else if (Array.isArray(card.elements)) {
    bodyText = renderCardBlocks(card.elements).trim();
  }

  let head = "[卡片]";
  if (title) head += ` ${title}`;
  if (cardDesc && !head.includes(cardDesc)) head += ` (${cardDesc})`;

  if (bodyText) {
    return normalizeCardText(`${head}\n${bodyText}`);
  }
  return head;
}

function extractTitlePrefixBeforeJson(content: string): string {
  const idx = content.search(RAW_CARD_JSON_RE);
  if (idx < 0) return "";
  return content
    .slice(0, idx)
    .replace(/^\[卡片\]\s*/, "")
    .trim();
}

/**
 * Best-effort readable extraction from truncated raw jsonCard/content_data strings
 * when offline or when remote hydration is unavailable.
 */
export function extractFallbackFromTruncatedCardJson(
  rawSource: string,
  fallbackTitle = "",
): string | null {
  if (!rawSource) return null;

  // Unescape double-encoded jsonCard inside truncated content_data if present
  let target = rawSource;
  const jcMatch = /"jsonCard"\s*:\s*"/.exec(rawSource);
  if (jcMatch) {
    const slice = rawSource.slice(jcMatch.index + jcMatch[0].length);
    target = slice
      .replace(/\\"/g, '"')
      .replace(/\\n/g, "\n")
      .replace(/\\\\/g, "\\");
  }

  // Skip Schema 2.0 fallback body if newBody is present
  const newBodyIdx = target.indexOf('"newBody"');
  if (newBodyIdx >= 0) {
    target = target.slice(newBodyIdx);
  }

  const tokens: string[] = [];
  const tokenRe = /"tag"\s*:\s*"(br|hr)"|"content"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(target)) !== null) {
    if (match[1] === "br") {
      tokens.push("\n");
      continue;
    }
    if (match[1] === "hr") {
      tokens.push("\n---\n");
      continue;
    }
    const rawStr = match[2] ?? "";
    let decoded = rawStr;
    try {
      decoded = JSON.parse(`"${rawStr}"`) as string;
    } catch {
      // Keep raw substring if truncated mid-escape
    }
    if (!decoded || UPGRADE_PLACEHOLDER_RE.test(decoded)) continue;
    tokens.push(decoded);
  }

  const body = normalizeCardText(tokens.join(""));
  const title = fallbackTitle.trim();
  if (!body && !title) return null;
  const head = title ? `[卡片] ${title}` : "[卡片]";
  return body ? `${head}\n${body}` : head;
}

export interface FormattedMessageContent {
  content: string;
  needsRemoteHydration: boolean;
}

export function formatStoredMessageContent(
  rawContent: string,
  contentDataRaw = "",
  msgType = 0,
): FormattedMessageContent {
  const content = rawContent || "";
  const isCard = msgType === 14 || content.startsWith("[卡片]");
  if (!isCard) {
    return { content, needsRemoteHydration: false };
  }

  const cdTrimmed = (contentDataRaw || "").trim();
  const hasRawJsonInContent = RAW_CARD_JSON_RE.test(content);
  const titleFromContent = hasRawJsonInContent
    ? extractTitlePrefixBeforeJson(content)
    : content.replace(/^\[卡片\]\s*/, "").split("\n")[0]?.trim() || "";

  if (cdTrimmed) {
    try {
      const cd = JSON.parse(cdTrimmed) as Record<string, unknown>;
      if (isRecord(cd)) {
        const cardHeader = isRecord(cd.cardHeader) ? cd.cardHeader : {};
        const title = String(cardHeader.title ?? cardHeader.mainTitle ?? "").trim() || titleFromContent;
        const cardDesc = String(cd.cardDesc ?? "").trim();

        if (typeof cd.jsonCard === "string" && cd.jsonCard.trim()) {
          const extracted = extractCardTextFromJsonCard(cd.jsonCard, { title, cardDesc });
          if (extracted) {
            return { content: extracted, needsRemoteHydration: false };
          }
          const fallback = extractFallbackFromTruncatedCardJson(cd.jsonCard, title);
          return { content: fallback || content, needsRemoteHydration: true };
        }

        // Valid content_data JSON without jsonCard: check whether it was pulled with an older
        // x-command-version and downgraded to an upgrade placeholder / header-only card.
        const isRealFeishuCard =
          "cardVersion" in cd || "richtext" in cd || "cardId" in cd || "botId" in cd;
        if (isRealFeishuCard) {
          const looksHeaderOnlyOrBroken =
            !content.includes("\n") ||
            hasRawJsonInContent ||
            UPGRADE_PLACEHOLDER_RE.test(content) ||
            UPGRADE_PLACEHOLDER_RE.test(cdTrimmed);
          if (looksHeaderOnlyOrBroken) {
            return { content, needsRemoteHydration: true };
          }
        }
        return { content, needsRemoteHydration: false };
      }
    } catch {
      // content_data was truncated (e.g., at 20,000 chars in older LarkAgentX storage)
      const fallback =
        extractFallbackFromTruncatedCardJson(cdTrimmed, titleFromContent) ||
        (hasRawJsonInContent
          ? extractFallbackFromTruncatedCardJson(content, titleFromContent)
          : null);
      return {
        content: fallback || content,
        needsRemoteHydration: true,
      };
    }
  }

  if (hasRawJsonInContent) {
    const idx = content.search(RAW_CARD_JSON_RE);
    if (idx >= 0) {
      const jsonPart = content.slice(idx);
      const extracted = extractCardTextFromJsonCard(jsonPart, { title: titleFromContent });
      if (extracted) {
        return { content: extracted, needsRemoteHydration: false };
      }
      const fallback = extractFallbackFromTruncatedCardJson(jsonPart, titleFromContent);
      return {
        content: fallback || content,
        needsRemoteHydration: true,
      };
    }
  }

  return { content, needsRemoteHydration: false };
}
