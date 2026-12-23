import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ChatWorkspaceBinding } from "../shared/contracts";
import { expandHome } from "./paths";

export interface PreRouterProjectCandidate {
  name: string;
  cwd: string;
  boundChats: string[];
  activeSessionTitles: string[];
  recentContacts: string[];
  lastActiveAgeLabel?: string;
  localSummary: string;
}

export interface ExplicitSelfCommandTarget {
  targetQuery: string;
  cleanedInstruction: string;
}

const LOCAL_SUMMARY_CACHE_TTL_MS = 5 * 60_000;
const localSummaryCache = new Map<string, { value: string; expiresAt: number }>();

const BOILERPLATE_HEADING_RE =
  /^(?:#+\s*)?(?:feature\s*space\s*工作说明|claude\.md|agents\.md|readme(?:\.md)?|workhub\s*操作约定)$/i;
const BOILERPLATE_LINE_RE =
  /^(?:<!--|-->|<a\b|<img\b|<picture\b|<\/picture|<source\b|<p\b|<\/p>|<div\b|<\/div>|<h[1-6]\b|<\/h[1-6]>|<br\b|<span\b|<\/span>|!\[|\[!\[|\[[^\]]+\]\([^)]+\)\s*[·|]|此目录是(?:远程)?跨仓库工作视图|本文件仅保留|本仓库的\s*agent\s*操作约定|>\s*⚠️)/i;

function normalizePathKey(raw?: string | null): string {
  const expanded = expandHome(raw ?? "").trim();
  if (!expanded) return "";
  if (expanded === "/") return "/";
  return expanded.replace(/\/+$/, "");
}

function cleanSnippet(raw: string, maxLen = 110): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen)}…`;
}

function extractFirstMeaningfulMarkdownLine(content: string): string {
  const lines = content.split(/\r?\n/);
  for (const raw of lines.slice(0, 40)) {
    const line = raw.trim();
    if (!line || line === "---" || line === "```") continue;
    if (BOILERPLATE_HEADING_RE.test(line) || BOILERPLATE_LINE_RE.test(line)) continue;
    const stripped = line.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").replace(/`/g, "").trim();
    if (stripped.length < 6) continue;
    if (BOILERPLATE_HEADING_RE.test(stripped) || BOILERPLATE_LINE_RE.test(stripped)) continue;
    return cleanSnippet(stripped, 110);
  }
  return "";
}

/**
 * Extracts a concise, zero-LLM local description for a project directory
 * using Feature Space meta.json, package.json description, or README/AGENTS intro.
 */
export function extractLocalProjectSummary(rawCwd: string, nowMs = Date.now()): string {
  const cwd = normalizePathKey(rawCwd);
  if (!cwd) return "";

  const cached = localSummaryCache.get(cwd);
  if (cached && cached.expiresAt > nowMs) {
    return cached.value;
  }

  let summary = "";
  try {
    if (existsSync(cwd) && statSync(cwd).isDirectory()) {
      // 1. Feature Space meta.json (repo names + optional description/title)
      const metaPath = path.join(cwd, "meta.json");
      if (existsSync(metaPath)) {
        try {
          const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
          const parts: string[] = [];
          for (const key of ["summary", "description", "title"]) {
            const val = meta[key];
            if (typeof val === "string" && val.trim()) {
              parts.push(cleanSnippet(val, 60));
              break;
            }
          }
          if (Array.isArray(meta.repos)) {
            const repoNames = meta.repos
              .map((r) => (r && typeof r === "object" ? String((r as Record<string, unknown>).name ?? "").trim() : ""))
              .filter(Boolean)
              .slice(0, 4);
            if (repoNames.length > 0) {
              parts.push(`repos=${repoNames.join(",")}`);
            }
          }
          summary = cleanSnippet(parts.join(" | "), 110);
        } catch {
          // ignore invalid meta.json
        }
      }

      // 2. package.json description
      if (!summary) {
        const pkgPath = path.join(cwd, "package.json");
        if (existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { description?: unknown };
            if (typeof pkg.description === "string" && pkg.description.trim()) {
              summary = cleanSnippet(pkg.description, 110);
            }
          } catch {
            // ignore
          }
        }
      }

      // 3. README.md / AGENTS.md first meaningful sentence
      if (!summary) {
        for (const docName of ["README.md", "AGENTS.md"]) {
          const docPath = path.join(cwd, docName);
          if (!existsSync(docPath)) continue;
          try {
            const raw = readFileSync(docPath, "utf8").slice(0, 2048);
            const line = extractFirstMeaningfulMarkdownLine(raw);
            if (line) {
              summary = line;
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  } catch {
    summary = "";
  }

  localSummaryCache.set(cwd, { value: summary, expiresAt: nowMs + LOCAL_SUMMARY_CACHE_TTL_MS });
  return summary;
}

export function buildProjectContextSummaries(options: {
  projects: Array<{ id?: string; name: string; cwd: string }>;
  defaultWorkspaceCwd?: string;
  chatWorkspaces?: Record<string, ChatWorkspaceBinding>;
  resolveChatName?: (chatId: string) => string;
  foregroundAgents: Array<{ id: string; title: string; cwd: string; updatedAtMs?: number }>;
  agentContactsMap?: ReadonlyMap<string, string[]>;
  formatAge?: (ageSec: number) => string;
  nowMs?: number;
}): PreRouterProjectCandidate[] {
  const nowMs = options.nowMs ?? Date.now();
  const defaultNorm = normalizePathKey(options.defaultWorkspaceCwd);
  const byCwd = new Map<string, PreRouterProjectCandidate & { _latestActiveMs: number }>();

  const ensureEntry = (
    cwdRaw: string,
    fallbackName?: string,
  ): (PreRouterProjectCandidate & { _latestActiveMs: number }) | null => {
    const norm = normalizePathKey(cwdRaw);
    if (!norm || norm === defaultNorm) return null;
    let entry = byCwd.get(norm);
    if (!entry) {
      const base = norm.split("/").filter(Boolean).pop() || norm;
      entry = {
        name: (fallbackName || "").trim() || base,
        cwd: norm,
        boundChats: [],
        activeSessionTitles: [],
        recentContacts: [],
        localSummary: extractLocalProjectSummary(norm, nowMs),
        _latestActiveMs: 0,
      };
      byCwd.set(norm, entry);
    }
    return entry;
  };

  for (const p of options.projects) {
    ensureEntry(p.cwd, p.name);
  }

  for (const [chatId, binding] of Object.entries(options.chatWorkspaces ?? {})) {
    const entry = ensureEntry(binding?.cwd ?? "", binding?.label);
    if (!entry) continue;
    const chatLabel = options.resolveChatName?.(chatId)?.trim() || binding?.label?.trim() || chatId;
    if (chatLabel && !entry.boundChats.includes(chatLabel)) {
      entry.boundChats.push(chatLabel);
    }
  }

  for (const ag of options.foregroundAgents) {
    const entry = ensureEntry(ag.cwd);
    if (!entry) continue;
    if (ag.updatedAtMs && ag.updatedAtMs > entry._latestActiveMs) {
      entry._latestActiveMs = ag.updatedAtMs;
    }
    if (ag.title && !entry.activeSessionTitles.includes(ag.title) && entry.activeSessionTitles.length < 3) {
      entry.activeSessionTitles.push(ag.title);
    }
    const contacts = options.agentContactsMap?.get(ag.id) ?? [];
    for (const c of contacts) {
      if (c && !entry.recentContacts.includes(c) && entry.recentContacts.length < 4) {
        entry.recentContacts.push(c);
      }
    }
  }

  return [...byCwd.values()]
    .sort((a, b) => {
      const ageScore = (ms: number) => (ms > 0 ? 10 / (1 + Math.max(0, (nowMs - ms) / 3_600_000) / 6) : 0);
      const score = (x: PreRouterProjectCandidate & { _latestActiveMs: number }) =>
        ageScore(x._latestActiveMs) +
        x.activeSessionTitles.length * 3 +
        x.boundChats.length * 2 +
        x.recentContacts.length * 1.5;
      return score(b) - score(a);
    })
    .map(({ _latestActiveMs, ...rest }) => ({
      ...rest,
      ...(_latestActiveMs > 0 && options.formatAge
        ? { lastActiveAgeLabel: options.formatAge(Math.max(0, Math.floor((nowMs - _latestActiveMs) / 1000))) }
        : {}),
    }));
}

/**
 * Parses an optional leading `#target` selector right after `/ai`, e.g.:
 *   "/ai #xagent 帮我看下这个报错" -> { targetQuery: "xagent", cleanedInstruction: "帮我看下这个报错" }
 * Pure numeric tags like "#7414717173" (issue IDs) are ignored so they remain part of the instruction.
 */
export function parseExplicitSelfCommandTarget(instruction: string): ExplicitSelfCommandTarget | null {
  const trimmed = (instruction || "").trim();
  if (!trimmed.startsWith("#")) return null;
  const match = trimmed.match(/^#([^\s#,:：，]{1,36})(?:[\s,:：，]+([\s\S]*))?$/);
  if (!match?.[1]) return null;
  const tag = match[1].trim();
  if (!tag || /^\d+$/.test(tag)) return null;
  return {
    targetQuery: tag,
    cleanedInstruction: (match[2] ?? "").trim(),
  };
}

export function resolveExplicitTargetMatch(
  query: string,
  foregroundAgents: Array<{ id: string; title: string; cwd: string }>,
  projects: Array<{ name: string; cwd: string }>,
):
  | { kind: "agent"; agentId: string; label: string }
  | { kind: "project"; cwd: string; label: string }
  | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;

  const basename = (p: string) => p.replace(/\/+$/, "").split("/").filter(Boolean).pop()?.toLowerCase() ?? "";

  // 1. Exact or prefix match on active foreground session title or cwd basename
  const exactAgent = foregroundAgents.find(
    (a) => a.title.toLowerCase() === q || basename(a.cwd) === q,
  );
  if (exactAgent) {
    return { kind: "agent", agentId: exactAgent.id, label: exactAgent.title };
  }

  // 2. Exact match on Paseo project name or cwd basename
  const exactProject = projects.find(
    (p) => p.name.toLowerCase() === q || basename(p.cwd) === q,
  );
  if (exactProject) {
    return { kind: "project", cwd: exactProject.cwd, label: exactProject.name };
  }

  // 3. Fuzzy substring match on foreground session title first
  const fuzzyTitleAgent = foregroundAgents.find((a) => a.title.toLowerCase().includes(q));
  if (fuzzyTitleAgent) {
    return { kind: "agent", agentId: fuzzyTitleAgent.id, label: fuzzyTitleAgent.title };
  }

  // 4. Fuzzy substring match on Paseo project name / cwd
  const fuzzyProject = projects.find(
    (p) => p.name.toLowerCase().includes(q) || basename(p.cwd).includes(q) || p.cwd.toLowerCase().includes(q),
  );
  if (fuzzyProject) {
    return { kind: "project", cwd: fuzzyProject.cwd, label: fuzzyProject.name };
  }

  // 5. Fallback fuzzy match on foreground session cwd
  const fuzzyCwdAgent = foregroundAgents.find(
    (a) => basename(a.cwd).includes(q) || a.cwd.toLowerCase().includes(q),
  );
  if (fuzzyCwdAgent) {
    return { kind: "agent", agentId: fuzzyCwdAgent.id, label: fuzzyCwdAgent.title };
  }

  return null;
}

/**
 * Splits a search query into non-empty lowercase keywords and counts how many match `haystack`.
 * Fixes multi-word queries like "世界书 返回 去了解" returning 0 hits under raw `.includes()`.
 */
export function countKeywordMatches(haystack: string, query?: string): number {
  const q = (query ?? "").trim().toLowerCase();
  if (!q) return 1;
  const hay = (haystack ?? "").toLowerCase();
  if (hay.includes(q)) return 10;
  const tokens = q
    .split(/[\s,，、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 || /^[a-z0-9]$/i.test(t));
  if (tokens.length === 0) return 0;
  let hits = 0;
  for (const tok of tokens) {
    if (hay.includes(tok)) hits += 1;
  }
  return hits;
}
