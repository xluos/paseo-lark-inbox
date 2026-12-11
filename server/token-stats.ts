import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DraftItem, TokenStatsReport } from "../shared/contracts";

export const DEFAULT_USD_TO_CNY_RATE = 7.25;

export interface ModelPricing {
  tier: string;
  inputPer1M: number;
  cachedPer1M: number;
  outputPer1M: number;
}

/**
 * Public API reference pricing (USD per 1M tokens) for estimating token cost.
 */
export function resolveModelPricing(rawModel: string): ModelPricing {
  const m = (rawModel || "").toLowerCase();

  // Lightweight / router models (Doubao turbo, DeepSeek flash/eco, Gemini Flash-Lite / Hydrogen, GPT mini/nano)
  if (
    m.includes("doubao") ||
    m.includes("deepseek") ||
    m.includes("minimax") ||
    m.includes("-eco") ||
    m.includes("turbo")
  ) {
    return { tier: "轻量路由/Flash 档", inputPer1M: 0.15, cachedPer1M: 0.03, outputPer1M: 0.6 };
  }
  if (m.includes("hydrogen") || m.includes("flash-lite") || m.includes("nano")) {
    return { tier: "Gemini Flash-Lite 档", inputPer1M: 0.3, cachedPer1M: 0.03, outputPer1M: 2.5 };
  }
  if (/(^|[-_/])mini($|[-_/])/.test(m)) {
    return { tier: "GPT Mini 档", inputPer1M: 0.25, cachedPer1M: 0.025, outputPer1M: 2.0 };
  }

  // Claude family
  if (m.includes("opus")) {
    return { tier: "Claude Opus 档", inputPer1M: 15.0, cachedPer1M: 1.5, outputPer1M: 75.0 };
  }
  if (m.includes("sonnet")) {
    return { tier: "Claude Sonnet 档", inputPer1M: 3.0, cachedPer1M: 0.3, outputPer1M: 15.0 };
  }

  // Gemini family
  if (m.includes("carbon") || m.includes("argon") || (m.includes("gemini") && m.includes("pro"))) {
    return { tier: "Gemini Pro 旗舰档", inputPer1M: 4.0, cachedPer1M: 0.2, outputPer1M: 20.0 };
  }
  if (m.includes("neon") || m.includes("flash") || m.includes("gemini") || m.includes("antigravity")) {
    return { tier: "Gemini Workhorse 档", inputPer1M: 1.5, cachedPer1M: 0.15, outputPer1M: 7.5 };
  }

  // OpenAI / Codex family
  if (m.includes("gpt") || m.includes("codex") || m.includes("sol") || m.includes("terra") || m.includes("astra")) {
    return { tier: "GPT-5/Codex 主力档", inputPer1M: 1.25, cachedPer1M: 0.125, outputPer1M: 10.0 };
  }

  // Default fallback
  return { tier: "标准参考档", inputPer1M: 1.5, cachedPer1M: 0.15, outputPer1M: 7.5 };
}

export function calcCostUsd(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  pricing: ModelPricing,
): number {
  return (
    (inputTokens * pricing.inputPer1M +
      cachedInputTokens * pricing.cachedPer1M +
      outputTokens * pricing.outputPer1M) /
    1_000_000
  );
}

function roundUsd(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function roundPct(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 1000) / 10 : 0;
}

export interface TokenStatsOptions {
  paseoAgentsDir?: string;
  antigravityBrainDir?: string;
  codexSessionsDir?: string;
  chatAgentsPath?: string;
  routerUsagePath?: string;
  drafts?: DraftItem[];
  timezoneOffsetMinutes?: number;
  usdToCnyRate?: number;
  now?: () => number;
}

interface PaseoAgentFile {
  id?: string;
  provider?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  labels?: Record<string, string>;
  config?: { model?: string };
  runtimeInfo?: { model?: string; sessionId?: string };
  persistence?: {
    sessionId?: string;
    metadata?: {
      pluginProviderPersistence?: {
        data?: {
          sessionId?: string;
        };
      };
    };
  };
  lastUsage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
  };
}

interface TokenCounter {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  turns: number;
  steps: number;
}

function emptyCounter(): TokenCounter {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0, steps: 0 };
}

function totalOf(c: { inputTokens: number; cachedInputTokens: number; outputTokens: number }): number {
  return c.inputTokens + c.cachedInputTokens + c.outputTokens;
}

function formatDayInOffset(isoOrMs: string | number | undefined, offsetMinutes: number): string {
  if (isoOrMs == null || isoOrMs === "") return "";
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) {
    return typeof isoOrMs === "string" && isoOrMs.length >= 10 ? isoOrMs.slice(0, 10) : "";
  }
  const shifted = new Date(ms + offsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function extractSessionId(agent: PaseoAgentFile): string {
  const fromPlugin = agent.persistence?.metadata?.pluginProviderPersistence?.data?.sessionId;
  if (typeof fromPlugin === "string" && fromPlugin.trim()) {
    return fromPlugin.trim();
  }
  const raw = agent.persistence?.sessionId || agent.runtimeInfo?.sessionId || "";
  if (raw.startsWith("plugin:")) {
    try {
      const parsed = JSON.parse(raw.slice(7)) as { data?: { sessionId?: string } };
      if (parsed?.data?.sessionId) return parsed.data.sessionId;
    } catch {
      // ignore malformed wrapper
    }
  }
  return raw.trim();
}

function loadKnownLarkAgentIds(chatAgentsPath: string): Set<string> {
  const ids = new Set<string>();
  if (!chatAgentsPath || !existsSync(chatAgentsPath)) return ids;
  try {
    const raw = JSON.parse(readFileSync(chatAgentsPath, "utf8")) as {
      chats?: Record<string, { agentId?: string }>;
      archivedSessions?: Record<string, Array<{ agentId?: string }>>;
    };
    for (const rec of Object.values(raw.chats ?? {})) {
      if (rec?.agentId) ids.add(rec.agentId);
    }
    for (const list of Object.values(raw.archivedSessions ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item?.agentId) ids.add(item.agentId);
      }
    }
  } catch {
    // ignore corrupt map file
  }
  return ids;
}

function listJsonFilesRecursive(dir: string, maxDepth: number): string[] {
  const out: string[] = [];
  if (!dir || !existsSync(dir)) return out;

  const walk = (current: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        out.push(full);
      }
    }
  };

  walk(dir, 0);
  return out;
}

function indexCodexRolloutFiles(codexSessionsDir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!codexSessionsDir || !existsSync(codexSessionsDir)) return map;

  const walk = (current: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < 5) walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        map.set(entry.name, full);
      }
    }
  };

  walk(codexSessionsDir, 0);
  return map;
}

function isLarkAgent(agent: PaseoAgentFile, knownIds: ReadonlySet<string>): boolean {
  const labels = agent.labels ?? {};
  const title = agent.title ?? "";
  const id = agent.id ?? "";
  return (
    labels["lark-inbox/assistant"] === "true" ||
    "lark-inbox/chat-id" in labels ||
    (id.length > 0 && knownIds.has(id)) ||
    title.startsWith("飞书 ·") ||
    title.startsWith("[飞书]")
  );
}

interface ParsedAgentUsage {
  source: "antigravity_transcript" | "codex_rollout" | "last_usage_fallback" | "missing";
  total: TokenCounter;
  byDay: Map<string, TokenCounter>;
  byModel: Map<string, TokenCounter>;
}

function parseAntigravityTranscript(
  transcriptPath: string,
  fallbackDay: string,
  fallbackModel: string,
  offsetMinutes: number,
): ParsedAgentUsage | null {
  if (!existsSync(transcriptPath)) return null;
  const total = emptyCounter();
  const byDay = new Map<string, TokenCounter>();
  const byModel = new Map<string, TokenCounter>();

  let raw = "";
  try {
    raw = readFileSync(transcriptPath, "utf8");
  } catch {
    return null;
  }

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const day =
      formatDayInOffset(typeof rec.created_at === "string" ? rec.created_at : undefined, offsetMinutes) ||
      fallbackDay;

    if (rec.type === "USER_INPUT") {
      total.turns += 1;
      if (day) {
        const d = byDay.get(day) ?? emptyCounter();
        d.turns += 1;
        byDay.set(day, d);
      }
    }

    if ("input_tokens" in rec || "output_tokens" in rec) {
      const inputTokens = typeof rec.input_tokens === "number" ? rec.input_tokens : 0;
      const cachedInputTokens = typeof rec.cache_read_tokens === "number" ? rec.cache_read_tokens : 0;
      const outputTokens = typeof rec.output_tokens === "number" ? rec.output_tokens : 0;
      const model =
        (typeof rec.model === "string" && rec.model.trim()) || fallbackModel || "antigravity/unknown";
      const pricing = resolveModelPricing(model);
      const stepCost = calcCostUsd(inputTokens, cachedInputTokens, outputTokens, pricing);

      total.steps += 1;
      total.inputTokens += inputTokens;
      total.cachedInputTokens += cachedInputTokens;
      total.outputTokens += outputTokens;
      total.costUsd += stepCost;

      if (day) {
        const d = byDay.get(day) ?? emptyCounter();
        d.steps += 1;
        d.inputTokens += inputTokens;
        d.cachedInputTokens += cachedInputTokens;
        d.outputTokens += outputTokens;
        d.costUsd += stepCost;
        byDay.set(day, d);
      }

      const m = byModel.get(model) ?? emptyCounter();
      m.steps += 1;
      m.inputTokens += inputTokens;
      m.cachedInputTokens += cachedInputTokens;
      m.outputTokens += outputTokens;
      m.costUsd += stepCost;
      byModel.set(model, m);
    }
  }

  return { source: "antigravity_transcript", total, byDay, byModel };
}

function parseCodexRollout(
  rolloutPath: string,
  fallbackDay: string,
  fallbackModel: string,
): ParsedAgentUsage | null {
  if (!existsSync(rolloutPath)) return null;
  let raw = "";
  try {
    raw = readFileSync(rolloutPath, "utf8");
  } catch {
    return null;
  }

  let turns = 0;
  let steps = 0;
  let lastTotal: Record<string, unknown> | null = null;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type !== "event_msg") continue;
    const payload = rec.payload as Record<string, unknown> | undefined;
    if (!payload) continue;
    if (payload.type === "user_message") {
      turns += 1;
    } else if (payload.type === "token_count") {
      const info = payload.info as Record<string, unknown> | undefined;
      const tu = info?.total_token_usage as Record<string, unknown> | undefined;
      if (tu) {
        lastTotal = tu;
        steps += 1;
      }
    }
  }

  if (!lastTotal) return null;
  const rawInput = typeof lastTotal.input_tokens === "number" ? lastTotal.input_tokens : 0;
  const cachedInputTokens =
    typeof lastTotal.cached_input_tokens === "number" ? lastTotal.cached_input_tokens : 0;
  const inputTokens = Math.max(0, rawInput - cachedInputTokens);
  const outMain = typeof lastTotal.output_tokens === "number" ? lastTotal.output_tokens : 0;
  const outReasoning =
    typeof lastTotal.reasoning_output_tokens === "number" ? lastTotal.reasoning_output_tokens : 0;
  const outputTokens = outMain + outReasoning;
  const modelKey = fallbackModel || "codex/unknown";
  const costUsd = calcCostUsd(inputTokens, cachedInputTokens, outputTokens, resolveModelPricing(modelKey));

  const total: TokenCounter = { inputTokens, cachedInputTokens, outputTokens, costUsd, turns, steps };
  const byDay = new Map<string, TokenCounter>();
  if (fallbackDay) byDay.set(fallbackDay, { ...total });
  const byModel = new Map<string, TokenCounter>();
  byModel.set(modelKey, { ...total });

  return { source: "codex_rollout", total, byDay, byModel };
}

function parseFallbackLastUsage(
  agent: PaseoAgentFile,
  fallbackDay: string,
  fallbackModel: string,
): ParsedAgentUsage | null {
  const u = agent.lastUsage;
  if (!u) return null;
  const inputTokens = typeof u.inputTokens === "number" ? u.inputTokens : 0;
  const cachedInputTokens = typeof u.cachedInputTokens === "number" ? u.cachedInputTokens : 0;
  const outputTokens = typeof u.outputTokens === "number" ? u.outputTokens : 0;
  if (inputTokens + cachedInputTokens + outputTokens <= 0) return null;

  const modelKey = fallbackModel || `${agent.provider || "unknown"}/unknown`;
  const costUsd = calcCostUsd(inputTokens, cachedInputTokens, outputTokens, resolveModelPricing(modelKey));
  const total: TokenCounter = {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    costUsd,
    turns: 1,
    steps: 1,
  };
  const byDay = new Map<string, TokenCounter>();
  if (fallbackDay) byDay.set(fallbackDay, { ...total });
  const byModel = new Map<string, TokenCounter>();
  byModel.set(modelKey, { ...total });
  return { source: "last_usage_fallback", total, byDay, byModel };
}

function parseRouterUsageLog(
  routerUsagePath: string,
  offsetMinutes: number,
): { total: TokenCounter; byDay: Map<string, TokenCounter>; byModel: Map<string, TokenCounter> } {
  const total = emptyCounter();
  const byDay = new Map<string, TokenCounter>();
  const byModel = new Map<string, TokenCounter>();
  if (!routerUsagePath || !existsSync(routerUsagePath)) {
    return { total, byDay, byModel };
  }
  let raw = "";
  try {
    raw = readFileSync(routerUsagePath, "utf8");
  } catch {
    return { total, byDay, byModel };
  }

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const inputTokens = typeof rec.inputTokens === "number" ? rec.inputTokens : 0;
    const cachedInputTokens = typeof rec.cachedInputTokens === "number" ? rec.cachedInputTokens : 0;
    const outputTokens = typeof rec.outputTokens === "number" ? rec.outputTokens : 0;
    const model =
      (typeof rec.model === "string" && rec.model.trim()) || "router/lightweight";
    const costUsd = calcCostUsd(inputTokens, cachedInputTokens, outputTokens, resolveModelPricing(model));
    const day = formatDayInOffset(
      (typeof rec.ts === "number" || typeof rec.ts === "string" ? rec.ts : undefined) ??
        (typeof rec.createdAt === "string" ? rec.createdAt : undefined),
      offsetMinutes,
    );

    total.steps += 1;
    total.turns += 1;
    total.inputTokens += inputTokens;
    total.cachedInputTokens += cachedInputTokens;
    total.outputTokens += outputTokens;
    total.costUsd += costUsd;

    if (day) {
      const d = byDay.get(day) ?? emptyCounter();
      d.steps += 1;
      d.turns += 1;
      d.inputTokens += inputTokens;
      d.cachedInputTokens += cachedInputTokens;
      d.outputTokens += outputTokens;
      d.costUsd += costUsd;
      byDay.set(day, d);
    }

    const m = byModel.get(model) ?? emptyCounter();
    m.steps += 1;
    m.inputTokens += inputTokens;
    m.cachedInputTokens += cachedInputTokens;
    m.outputTokens += outputTokens;
    m.costUsd += costUsd;
    byModel.set(model, m);
  }

  return { total, byDay, byModel };
}

function mergeCounter(target: TokenCounter, delta: TokenCounter): void {
  target.inputTokens += delta.inputTokens;
  target.cachedInputTokens += delta.cachedInputTokens;
  target.outputTokens += delta.outputTokens;
  target.costUsd += delta.costUsd;
  target.turns += delta.turns;
  target.steps += delta.steps;
}

export function computeLarkTokenStats(options: TokenStatsOptions = {}): TokenStatsReport {
  const home = homedir();
  const paseoAgentsDir = options.paseoAgentsDir ?? path.join(home, ".paseo", "agents");
  const antigravityBrainDir =
    options.antigravityBrainDir ?? path.join(home, ".gemini", "antigravity-cli", "brain");
  const codexSessionsDir = options.codexSessionsDir ?? path.join(home, ".codex", "sessions");
  const chatAgentsPath =
    options.chatAgentsPath ?? path.join(home, ".larkx", "paseo_chat_agents.json");
  const routerUsagePath =
    options.routerUsagePath ?? path.join(home, ".larkx", "paseo_router_usage.jsonl");
  const offsetMinutes = options.timezoneOffsetMinutes ?? 8 * 60;
  const usdToCnyRate = options.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE;
  const now = options.now ?? (() => Date.now());
  const drafts = options.drafts ?? [];

  const knownLarkIds = loadKnownLarkAgentIds(chatAgentsPath);
  const codexIndex = indexCodexRolloutFiles(codexSessionsDir);
  const agentFiles = listJsonFilesRecursive(paseoAgentsDir, 2);

  // Index drafts by agentId for outcome & chatType attribution
  const draftsByAgent = new Map<string, DraftItem[]>();
  for (const dr of drafts) {
    if (!dr.agentId) continue;
    const list = draftsByAgent.get(dr.agentId);
    if (list) list.push(dr);
    else draftsByAgent.set(dr.agentId, [dr]);
  }

  let larkAgentsTotal = 0;
  let larkAgentsCounted = 0;
  let larkAgentsMissing = 0;
  let otherAgentsCounted = 0;
  let otherTotalTokens = 0;
  let otherTotalCostUsd = 0;

  const larkTotal = emptyCounter();
  const dailyMap = new Map<string, { counter: TokenCounter; routingCostUsd: number; replyCostUsd: number }>();
  const modelMap = new Map<string, TokenCounter>();
  const chatMap = new Map<
    string,
    {
      chatId: string;
      chatName: string;
      chatType: string;
      agents: number;
      counter: TokenCounter;
    }
  >();

  const outcomeBuckets = {
    everSent: { agents: 0, counter: emptyCounter() },
    ignoredOnly: { agents: 0, counter: emptyCounter() },
    noDraftRecord: { agents: 0, counter: emptyCounter() },
  };
  const chatTypeBuckets = {
    p2p: { agents: 0, counter: emptyCounter() },
    group: { agents: 0, counter: emptyCounter() },
    unknown: { agents: 0, counter: emptyCounter() },
  };

  for (const fp of agentFiles) {
    let agent: PaseoAgentFile;
    try {
      agent = JSON.parse(readFileSync(fp, "utf8")) as PaseoAgentFile;
    } catch {
      continue;
    }

    const lark = isLarkAgent(agent, knownLarkIds);
    const provider = (agent.provider || "").trim();
    const sid = extractSessionId(agent);
    const fallbackDay = formatDayInOffset(agent.createdAt, offsetMinutes);
    const modelName =
      agent.runtimeInfo?.model ||
      agent.config?.model ||
      (provider ? `${provider}/unknown` : "unknown");
    const fullModelFallback = modelName.includes("/") ? modelName : `${provider || "unknown"}/${modelName}`;

    let parsed: ParsedAgentUsage | null = null;
    if (provider === "antigravity" && sid) {
      const tpath = path.join(antigravityBrainDir, sid, ".system_generated", "logs", "transcript.jsonl");
      parsed = parseAntigravityTranscript(tpath, fallbackDay, fullModelFallback, offsetMinutes);
    } else if (provider === "codex" && sid) {
      let rolloutPath: string | null = null;
      for (const [bn, fullPath] of codexIndex.entries()) {
        if (bn.includes(sid)) {
          rolloutPath = fullPath;
          break;
        }
      }
      if (rolloutPath) {
        parsed = parseCodexRollout(rolloutPath, fallbackDay, fullModelFallback);
      }
    }
    if (!parsed) {
      parsed = parseFallbackLastUsage(agent, fallbackDay, fullModelFallback);
    }

    if (!lark) {
      if (parsed) {
        otherAgentsCounted += 1;
        otherTotalTokens += totalOf(parsed.total);
        otherTotalCostUsd += parsed.total.costUsd;
      }
      continue;
    }

    larkAgentsTotal += 1;
    if (!parsed) {
      larkAgentsMissing += 1;
      continue;
    }

    larkAgentsCounted += 1;
    mergeCounter(larkTotal, parsed.total);

    const agentId = agent.id || "";
    const linkedDrafts = agentId ? draftsByAgent.get(agentId) ?? [] : [];
    let chatType: "p2p" | "group" | "unknown" = "unknown";
    let isIgnoredOnly = false;
    if (linkedDrafts.length === 0) {
      outcomeBuckets.noDraftRecord.agents += 1;
      mergeCounter(outcomeBuckets.noDraftRecord.counter, parsed.total);
    } else {
      const hasSent = linkedDrafts.some((d) => d.status === "sent");
      isIgnoredOnly = !hasSent;
      const bucket = hasSent ? outcomeBuckets.everSent : outcomeBuckets.ignoredOnly;
      bucket.agents += 1;
      mergeCounter(bucket.counter, parsed.total);

      const rawType = linkedDrafts[0]?.chatType;
      if (rawType === "p2p") chatType = "p2p";
      else if (rawType === "group" || rawType === "topic_group") chatType = "group";
    }

    for (const [day, c] of parsed.byDay.entries()) {
      const entry = dailyMap.get(day) ?? { counter: emptyCounter(), routingCostUsd: 0, replyCostUsd: 0 };
      mergeCounter(entry.counter, c);
      if (isIgnoredOnly) entry.routingCostUsd += c.costUsd;
      else entry.replyCostUsd += c.costUsd;
      dailyMap.set(day, entry);
    }
    for (const [model, c] of parsed.byModel.entries()) {
      const target = modelMap.get(model) ?? emptyCounter();
      mergeCounter(target, c);
      modelMap.set(model, target);
    }

    chatTypeBuckets[chatType].agents += 1;
    mergeCounter(chatTypeBuckets[chatType].counter, parsed.total);

    const chatId =
      agent.labels?.["lark-inbox/chat-id"] ||
      linkedDrafts[0]?.chatId ||
      agent.title ||
      agentId ||
      "unknown";
    const chatName =
      (agent.title && agent.title.replace(/^飞书\s*·\s*/, "").trim()) ||
      linkedDrafts[0]?.chatName ||
      chatId;

    const existingChat = chatMap.get(chatId);
    if (existingChat) {
      existingChat.agents += 1;
      if (existingChat.chatType === "unknown" && chatType !== "unknown") {
        existingChat.chatType = chatType;
      }
      mergeCounter(existingChat.counter, parsed.total);
    } else {
      chatMap.set(chatId, {
        chatId,
        chatName,
        chatType,
        agents: 1,
        counter: { ...parsed.total },
      });
    }
  }

  // Merge standalone pre-router usage log (if present)
  const routerUsage = parseRouterUsageLog(routerUsagePath, offsetMinutes);
  if (routerUsage.total.steps > 0) {
    mergeCounter(larkTotal, {
      ...routerUsage.total,
      turns: 0, // router calls are pre-checks, don't double-count user turns
    });
    for (const [day, c] of routerUsage.byDay.entries()) {
      const entry = dailyMap.get(day) ?? { counter: emptyCounter(), routingCostUsd: 0, replyCostUsd: 0 };
      mergeCounter(entry.counter, { ...c, turns: 0 });
      entry.routingCostUsd += c.costUsd;
      dailyMap.set(day, entry);
    }
    for (const [model, c] of routerUsage.byModel.entries()) {
      const target = modelMap.get(model) ?? emptyCounter();
      mergeCounter(target, c);
      modelMap.set(model, target);
    }
  }

  const larkTotalTokens = totalOf(larkTotal);
  const larkTotalCostUsd = larkTotal.costUsd;
  const allPaseoTokens = larkTotalTokens + otherTotalTokens;
  const allPaseoCostUsd = larkTotalCostUsd + otherTotalCostUsd;

  // Phase breakdown: preRouter + wastedTriage (routing/triage overhead) vs actualReply
  const preRouterCounter = routerUsage.total;
  const wastedTriageCounter = outcomeBuckets.ignoredOnly.counter;
  const routingTotalCounter = emptyCounter();
  mergeCounter(routingTotalCounter, preRouterCounter);
  mergeCounter(routingTotalCounter, wastedTriageCounter);

  const actualReplyCounter = emptyCounter();
  mergeCounter(actualReplyCounter, outcomeBuckets.everSent.counter);
  mergeCounter(actualReplyCounter, outcomeBuckets.noDraftRecord.counter);

  const formatPhase = (c: TokenCounter, calls: number) => {
    const tokens = totalOf(c);
    return {
      calls,
      inputTokens: c.inputTokens,
      cachedInputTokens: c.cachedInputTokens,
      outputTokens: c.outputTokens,
      totalTokens: tokens,
      costUsd: roundUsd(c.costUsd),
      tokenSharePercent: roundPct(tokens, larkTotalTokens),
      costSharePercent: roundPct(c.costUsd, larkTotalCostUsd),
    };
  };

  const daily = [...dailyMap.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 30)
    .map(([date, entry]) => ({
      date,
      turns: entry.counter.turns,
      steps: entry.counter.steps,
      inputTokens: entry.counter.inputTokens,
      cachedInputTokens: entry.counter.cachedInputTokens,
      outputTokens: entry.counter.outputTokens,
      totalTokens: totalOf(entry.counter),
      costUsd: roundUsd(entry.counter.costUsd),
      routingCostUsd: roundUsd(entry.routingCostUsd),
      replyCostUsd: roundUsd(entry.replyCostUsd),
    }));

  const byModel = [...modelMap.entries()]
    .map(([model, c]) => {
      const pricing = resolveModelPricing(model);
      return {
        model,
        pricingTier: pricing.tier,
        inputRatePer1M: pricing.inputPer1M,
        cachedRatePer1M: pricing.cachedPer1M,
        outputRatePer1M: pricing.outputPer1M,
        steps: c.steps,
        inputTokens: c.inputTokens,
        cachedInputTokens: c.cachedInputTokens,
        outputTokens: c.outputTokens,
        totalTokens: totalOf(c),
        costUsd: roundUsd(c.costUsd),
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd);

  const topChats = [...chatMap.values()]
    .map((entry) => ({
      chatId: entry.chatId,
      chatName: entry.chatName,
      chatType: entry.chatType,
      agents: entry.agents,
      turns: entry.counter.turns,
      steps: entry.counter.steps,
      inputTokens: entry.counter.inputTokens,
      cachedInputTokens: entry.counter.cachedInputTokens,
      outputTokens: entry.counter.outputTokens,
      totalTokens: totalOf(entry.counter),
      costUsd: roundUsd(entry.counter.costUsd),
    }))
    .sort((a, b) => b.costUsd - a.costUsd)
    .slice(0, 15);

  const formatBucket = (b: { agents: number; counter: TokenCounter }) => {
    const tokens = totalOf(b.counter);
    return {
      agents: b.agents,
      turns: b.counter.turns,
      inputTokens: b.counter.inputTokens,
      cachedInputTokens: b.counter.cachedInputTokens,
      outputTokens: b.counter.outputTokens,
      totalTokens: tokens,
      costUsd: roundUsd(b.counter.costUsd),
      sharePercent: roundPct(tokens, larkTotalTokens),
      costSharePercent: roundPct(b.counter.costUsd, larkTotalCostUsd),
    };
  };

  const draftsTotal = drafts.length;
  const draftsSent = drafts.filter((d) => d.status === "sent").length;
  const draftsIgnored = drafts.filter((d) => d.status === "ignored").length;
  const draftsAutoReplied = drafts.filter((d) => d.status === "sent" && d.autoReplied).length;
  const draftsGroupTotal = drafts.filter((d) => d.chatType === "group" || d.chatType === "topic_group").length;
  const draftsGroupIgnored = drafts.filter(
    (d) => (d.chatType === "group" || d.chatType === "topic_group") && d.status === "ignored",
  ).length;

  return {
    generatedAt: now(),
    usdToCnyRate,
    agentsTotal: larkAgentsTotal,
    agentsCounted: larkAgentsCounted,
    agentsMissing: larkAgentsMissing,
    otherAgentsCounted,
    turns: larkTotal.turns,
    steps: larkTotal.steps,
    inputTokens: larkTotal.inputTokens,
    cachedInputTokens: larkTotal.cachedInputTokens,
    outputTokens: larkTotal.outputTokens,
    totalTokens: larkTotalTokens,
    totalCostUsd: roundUsd(larkTotalCostUsd),
    avgTokensPerTurn: larkTotal.turns > 0 ? Math.round(larkTotalTokens / larkTotal.turns) : 0,
    avgCostUsdPerTurn: larkTotal.turns > 0 ? roundUsd(larkTotalCostUsd / larkTotal.turns) : 0,
    allPaseoTokens,
    allPaseoCostUsd: roundUsd(allPaseoCostUsd),
    shareOfPaseoPercent: roundPct(larkTotalTokens, allPaseoTokens),
    costShareOfPaseoPercent: roundPct(larkTotalCostUsd, allPaseoCostUsd),
    phaseBreakdown: {
      preRouter: formatPhase(preRouterCounter, preRouterCounter.steps),
      wastedTriage: formatPhase(wastedTriageCounter, wastedTriageCounter.turns),
      routingTotal: formatPhase(routingTotalCounter, preRouterCounter.steps + wastedTriageCounter.turns),
      actualReply: formatPhase(actualReplyCounter, actualReplyCounter.turns),
    },
    outcomeBreakdown: {
      everSent: formatBucket(outcomeBuckets.everSent),
      ignoredOnly: formatBucket(outcomeBuckets.ignoredOnly),
      noDraftRecord: formatBucket(outcomeBuckets.noDraftRecord),
    },
    chatTypeBreakdown: {
      p2p: formatBucket(chatTypeBuckets.p2p),
      group: formatBucket(chatTypeBuckets.group),
      unknown: formatBucket(chatTypeBuckets.unknown),
    },
    draftSummary: {
      total: draftsTotal,
      sent: draftsSent,
      ignored: draftsIgnored,
      autoReplied: draftsAutoReplied,
      groupTotal: draftsGroupTotal,
      groupIgnored: draftsGroupIgnored,
    },
    daily,
    byModel,
    topChats,
  };
}
