import type { PluginTheme } from "@getpaseo/plugin";

export interface FeishuPalette {
  isDark: boolean;
  /** Feishu brand blue for @mentions, active indicators, primary CTA */
  feishuBlue: string;
  feishuBlueSoft: string;
  feishuBlueBorder: string;
  /** Outgoing (my) message bubble */
  myBubbleBg: string;
  myBubbleBorder: string;
  myBubbleText: string;
  /** Incoming message bubble */
  inBubbleBg: string;
  inBubbleBorder: string;
  inBubbleText: string;
  /** Chat canvas background */
  chatCanvasBg: string;
  /** Selected conversation row in left sidebar */
  selectedRowBg: string;
  selectedRowBorder: string;
  /** AI draft dock surface */
  draftDockBg: string;
  draftDockHeaderBg: string;
  draftDockBorder: string;
  /** Status pills */
  successBg: string;
  successText: string;
  warnBg: string;
  warnText: string;
  dangerBg: string;
  dangerText: string;
  aiBadgeBg: string;
  aiBadgeText: string;
}

function parseHexLuminance(color: string): number | null {
  const trimmed = color.trim();
  const hex = trimmed.startsWith("#") ? trimmed.slice(1) : "";
  if (hex.length === 3) {
    const r = Number.parseInt(hex[0] + hex[0], 16);
    const g = Number.parseInt(hex[1] + hex[1], 16);
    const b = Number.parseInt(hex[2] + hex[2], 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  if (hex.length >= 6) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  const rgb = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  return null;
}

export function buildFeishuPalette(theme: PluginTheme): FeishuPalette {
  const lum = parseHexLuminance(theme.colors.surface0);
  const isDark = lum !== null ? lum < 0.45 : false;

  if (isDark) {
    return {
      isDark: true,
      feishuBlue: "#5B9BFF",
      feishuBlueSoft: "#1B2E4B",
      feishuBlueBorder: "#2D4F82",
      myBubbleBg: "#1B3358",
      myBubbleBorder: "#2B4C7E",
      myBubbleText: "#EDF4FF",
      inBubbleBg: theme.colors.surface1,
      inBubbleBorder: theme.colors.border,
      inBubbleText: theme.colors.foreground,
      chatCanvasBg: theme.colors.surface0,
      selectedRowBg: "#1A2B45",
      selectedRowBorder: "#335C99",
      draftDockBg: "#162033",
      draftDockHeaderBg: "#1B2942",
      draftDockBorder: "#2E4A75",
      successBg: "#143326",
      successText: "#4ADE80",
      warnBg: "#362814",
      warnText: "#FBBF24",
      dangerBg: "#3A191E",
      dangerText: "#F87171",
      aiBadgeBg: "#26234D",
      aiBadgeText: "#A5B4FC",
    };
  }

  return {
    isDark: false,
    feishuBlue: "#3370FF",
    feishuBlueSoft: "#EEF4FF",
    feishuBlueBorder: "#C5D9FF",
    myBubbleBg: "#E6F0FF",
    myBubbleBorder: "#C6DCFF",
    myBubbleText: "#1F2329",
    inBubbleBg: "#FFFFFF",
    inBubbleBorder: "#E5E7EB",
    inBubbleText: "#1F2329",
    chatCanvasBg: "#F6F7F9",
    selectedRowBg: "#EDF3FF",
    selectedRowBorder: "#BFD4FF",
    draftDockBg: "#FFFFFF",
    draftDockHeaderBg: "#F2F6FF",
    draftDockBorder: "#D0E0FF",
    successBg: "#EAF8F0",
    successText: "#12804A",
    warnBg: "#FFF6E6",
    warnText: "#B45309",
    dangerBg: "#FEF0F0",
    dangerText: "#D93025",
    aiBadgeBg: "#F0EDFF",
    aiBadgeText: "#5B4AE6",
  };
}

const AVATAR_COLORS_LIGHT = [
  { bg: "#E6F0FF", text: "#245BDB" },
  { bg: "#E6F7F2", text: "#0E8762" },
  { bg: "#F1ECFF", text: "#6547E8" },
  { bg: "#FFF2E2", text: "#C7630A" },
  { bg: "#FCEBF4", text: "#C22E78" },
  { bg: "#E8F5FE", text: "#0F74B8" },
];

const AVATAR_COLORS_DARK = [
  { bg: "#1E3354", text: "#85B4FF" },
  { bg: "#173830", text: "#5EEAD4" },
  { bg: "#2B224D", text: "#C4B5FD" },
  { bg: "#3F2A16", text: "#FDBA74" },
  { bg: "#421D32", text: "#F9A8D4" },
  { bg: "#183347", text: "#7DD3FC" },
];

export function getAvatarTone(key: string, isDark: boolean): { bg: string; text: string } {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  const palette = isDark ? AVATAR_COLORS_DARK : AVATAR_COLORS_LIGHT;
  return palette[hash % palette.length];
}

export function getAvatarInitial(name: string): string {
  const cleaned = name.replace(/^[\s【\[「（(]+/, "").trim();
  if (!cleaned) return "飞";
  return cleaned.slice(0, 1).toUpperCase();
}

export interface TextSegment {
  text: string;
  isMention: boolean;
}

const MENTION_RE = /(@(?:所有人|all|[\u4e00-\u9fa5A-Za-z0-9_.-]{1,24}))/g;

export function cleanMessageText(raw: string): string {
  let text = (raw || "").trim();
  if (text.startsWith("[富文本]")) {
    text = text.replace(/^\[富文本\]\s*/, "");
  }
  return text || "(非文本消息)";
}

export function splitMentionSegments(raw: string): TextSegment[] {
  const cleaned = cleanMessageText(raw);
  const parts = cleaned.split(MENTION_RE);
  const segments: TextSegment[] = [];
  for (const part of parts) {
    if (!part) continue;
    const isMention = part.startsWith("@") && part.length > 1;
    segments.push({ text: part, isMention });
  }
  return segments.length > 0 ? segments : [{ text: cleaned, isMention: false }];
}

export function formatListTime(tsMsOrSec: number): string {
  if (!tsMsOrSec) return "";
  const ms = tsMsOrSec < 1e12 ? tsMsOrSec * 1000 : tsMsOrSec;
  const d = new Date(ms);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "昨天";
  }
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

export function formatFullTime(tsMsOrSec: number): string {
  if (!tsMsOrSec) return "";
  const ms = tsMsOrSec < 1e12 ? tsMsOrSec * 1000 : tsMsOrSec;
  const d = new Date(ms);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
