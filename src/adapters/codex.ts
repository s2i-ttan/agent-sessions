import os from "node:os";
import path from "node:path";
import {
  computeDayKey,
  computeProjectionRev,
  extractToolTarget,
  normalizeModel,
  toolKind,
} from "../taxonomy.ts";
import type {
  AdapterContext,
  AgentAdapter,
  DiscoveryResult,
  ParsedSession,
  ToolEvent,
  UnifiedMessage,
  UsageEvent,
} from "../types.ts";
import { addTokens, tokenTotal } from "./tokens.ts";
import {
  buildSearchText,
  cleanTitle,
  deriveSessionFields,
  makePreview,
  nonNegInt,
  projectNameFromCwd,
  readJsonlLines,
  readJsonlWithStats,
  safeTimestamp,
  shellQuote,
  walkJsonlFiles,
  walkJsonlFilesDetailed,
} from "./utils.ts";

function sessionsRoot(homeDir = os.homedir()): string {
  return path.join(homeDir, ".codex", "sessions");
}

function archivedRoot(homeDir = os.homedir()): string {
  return path.join(homeDir, ".codex", "archived_sessions");
}

export function loadCodexTitleMap(homeDir = os.homedir()): Map<string, string> {
  const map = new Map<string, string>();
  const indexPath = path.join(homeDir, ".codex", "session_index.jsonl");
  for (const raw of readJsonlLines(indexPath)) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (typeof o.id === "string" && typeof o.thread_name === "string" && o.thread_name.trim()) {
      map.set(o.id, o.thread_name.trim());
    }
  }
  return map;
}

const HARNESS_PREFIXES = [
  "<environment_context>",
  "<AGENTS.md>",
  "<INSTRUCTIONS>",
  "# AGENTS.md instructions",
  "<turn_aborted>",
  "<user_instructions>",
  "<skills_instructions>",
  "<permissions instructions>",
];

function isHarnessText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return HARNESS_PREFIXES.some((prefix) => t.startsWith(prefix));
}

function extractContentTexts(content: unknown, skipHarness: boolean): string {
  if (typeof content === "string") {
    return skipHarness && isHarnessText(content) ? "" : content.trim();
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      (rec.type === "input_text" ||
        rec.type === "output_text" ||
        rec.type === "text") &&
      typeof rec.text === "string"
    ) {
      if (skipHarness && isHarnessText(rec.text)) continue;
      if (rec.text.trim()) parts.push(rec.text.trim());
    }
  }
  return parts.join("\n\n");
}

function extractIdFromFilename(filePath: string): string {
  const base = path.basename(filePath, ".jsonl");
  const match = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return match ? match[1] : base;
}

function parseCodexExitCode(text: string): number | null {
  const m = text.match(/(?:"exit_code"\s*:\s*|Exit code[:\s]+|Process exited with code\s+)(-?\d+)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

const KNOWN_TYPES = new Set([
  "session_meta",
  "turn_context",
  "response_item",
  "event_msg",
  "compacted",
]);

function discoverDetailed(homeDir = os.homedir()): DiscoveryResult {
  const a = walkJsonlFilesDetailed(sessionsRoot(homeDir));
  const b = walkJsonlFilesDetailed(archivedRoot(homeDir));
  return {
    files: [...a.files, ...b.files],
    complete: a.complete && b.complete,
    dirExists: a.dirExists || b.dirExists,
    readErrors: a.readErrors + b.readErrors,
  };
}

export const codexAdapter: AgentAdapter = {
  agent: "codex",

  watchDirs(homeDir = os.homedir()): string[] {
    return [sessionsRoot(homeDir), archivedRoot(homeDir)];
  },

  discoverFiles(homeDir = os.homedir()): string[] {
    return [
      ...walkJsonlFiles(sessionsRoot(homeDir)),
      ...walkJsonlFiles(archivedRoot(homeDir)),
    ];
  },

  discoverFilesDetailed(homeDir = os.homedir()): DiscoveryResult {
    return discoverDetailed(homeDir);
  },

  parseFile(
    filePath: string,
    stat: { mtimeMs: number; size: number },
    context?: AdapterContext,
  ): ParsedSession | null {
    const { records, rawText, totalLines, badLines } = readJsonlWithStats(filePath);
    if (records.length === 0) return null;

    const homeDir = context?.homeDir ?? os.homedir();
    const titleMap = context?.codexTitles ?? loadCodexTitleMap(homeDir);
    const isArchived = filePath.startsWith(archivedRoot(homeDir) + path.sep);

    let externalId: string | null = null;
    let cwd: string | null = null;
    let model: string | null = null;
    let agentVersion: string | null = null;
    let minTs: number | null = null;
    let maxTs: number | null = null;
    let compactionCount = 0;
    const unknownTypes: Record<string, number> = {};

    const tokensByModel = new Map<string, number>();
    const usage: UsageEvent[] = [];
    const tools: ToolEvent[] = [];
    const toolByCallId = new Map<string, number>();
    let previousTotal = 0;
    let prevInput = 0;
    let prevOutput = 0;
    let prevCacheRead = 0;
    let prevCacheWrite = 0;
    let prevReasoning = 0;

    const messages: UnifiedMessage[] = [];
    const fallbackEvents: UnifiedMessage[] = [];

    const delta = (cur: number, prev: number) => (cur >= prev ? cur - prev : cur);

    for (const raw of records) {
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;

      const ts = safeTimestamp(o.timestamp);
      if (ts !== null) {
        if (minTs === null || ts < minTs) minTs = ts;
        if (maxTs === null || ts > maxTs) maxTs = ts;
      }

      const type = typeof o.type === "string" ? o.type : "";
      if (type && !KNOWN_TYPES.has(type)) {
        unknownTypes[type] = (unknownTypes[type] ?? 0) + 1;
      }
      const payload =
        o.payload && typeof o.payload === "object"
          ? (o.payload as Record<string, unknown>)
          : null;

      if (type === "compacted") {
        compactionCount++;
        continue;
      }

      if (type === "session_meta" && payload) {
        if (typeof payload.id === "string" && payload.id) externalId = payload.id;
        else if (typeof payload.session_id === "string" && payload.session_id) {
          externalId = payload.session_id;
        }
        if (typeof payload.cwd === "string" && payload.cwd) cwd = payload.cwd;
        if (typeof payload.cli_version === "string" && payload.cli_version) {
          agentVersion = payload.cli_version;
        } else if (typeof payload.version === "string" && payload.version) {
          agentVersion = payload.version;
        }
        const metaTs = safeTimestamp(payload.timestamp);
        if (metaTs !== null && (minTs === null || metaTs < minTs)) {
          minTs = metaTs;
        }
        continue;
      }

      if (type === "turn_context" && payload) {
        if (!cwd && typeof payload.cwd === "string" && payload.cwd) cwd = payload.cwd;
        if (typeof payload.model === "string" && payload.model) model = payload.model;
        continue;
      }

      if (type === "response_item" && payload) {
        const pType = typeof payload.type === "string" ? payload.type : "";
        const pRole = typeof payload.role === "string" ? payload.role : "";

        if (
          pRole === "developer" ||
          pRole === "system" ||
          pType === "additional_tools"
        ) {
          continue;
        }

        if (pType === "message" && pRole === "user") {
          const text = extractContentTexts(payload.content, true);
          if (text) {
            messages.push({ role: "user", timestamp: ts, text });
          }
        } else if (pType === "message" && pRole === "assistant") {
          const text = extractContentTexts(payload.content, false);
          if (text) {
            messages.push({
              role: "assistant",
              timestamp: ts,
              text,
              model: model ?? undefined,
            });
          }
        } else if (pType === "function_call" || pType === "custom_tool_call") {
          const name = typeof payload.name === "string" ? payload.name : pType;
          const rawArgs = payload.arguments ?? payload.input;
          const args =
            typeof rawArgs === "string"
              ? rawArgs
              : rawArgs !== undefined
                ? JSON.stringify(rawArgs)
                : undefined;
          const callId =
            typeof payload.call_id === "string" ? payload.call_id : undefined;
          messages.push({
            role: "assistant",
            timestamp: ts,
            text: "",
            toolCalls: [{ id: callId, name, args }],
            model: model ?? undefined,
          });
          const kind = toolKind(name);
          const idx = tools.length;
          tools.push({
            seq: idx,
            ts,
            name,
            kind,
            target: extractToolTarget(name, kind, args) ?? null,
            status: "unknown",
            exitCode: null,
            durationMs: null,
          });
          if (callId) toolByCallId.set(callId, idx);
        } else if (
          pType === "function_call_output" ||
          pType === "custom_tool_call_output"
        ) {
          const out = payload.output;
          const text =
            typeof out === "string"
              ? out
              : out !== undefined
                ? JSON.stringify(out)
                : "";
          const callId =
            typeof payload.call_id === "string" ? payload.call_id : null;
          if (callId && toolByCallId.has(callId)) {
            const ev = tools[toolByCallId.get(callId)!];
            const exitCode = parseCodexExitCode(text);
            ev.exitCode = exitCode;
            if (text.includes("[Request interrupted")) {
              ev.status = "interrupted";
            } else if (exitCode !== null && exitCode !== 0) {
              ev.status = "error";
            } else {
              ev.status = "ok";
            }
          }
          if (text.trim()) {
            messages.push({ role: "tool", timestamp: ts, text: text.trim() });
          }
        }
        continue;
      }

      if (type === "event_msg" && payload) {
        const evType = typeof payload.type === "string" ? payload.type : "";
        if (evType === "token_count" && payload.info && typeof payload.info === "object") {
          const info = payload.info as Record<string, unknown>;
          const totalObj =
            info.total_token_usage && typeof info.total_token_usage === "object"
              ? (info.total_token_usage as Record<string, unknown>)
              : null;
          const total = tokenTotal(
            info.total_token_usage,
            "total_tokens",
            "input_tokens",
            "output_tokens",
          );
          if (total !== undefined) {
            // Rate-limit updates can repeat the same cumulative snapshot.
            if (total !== previousTotal || total === 0) {
              const dTotal = delta(total, previousTotal);
              addTokens(tokensByModel, model, dTotal);
              const curIn = nonNegInt(totalObj?.input_tokens);
              const curOut = nonNegInt(totalObj?.output_tokens);
              const curCr = nonNegInt(
                totalObj?.cached_input_tokens ?? totalObj?.cache_read_input_tokens,
              );
              const curCw = nonNegInt(totalObj?.cache_write_input_tokens);
              const curRe = nonNegInt(
                totalObj?.reasoning_output_tokens ?? totalObj?.reasoning_tokens,
              );
              if (dTotal > 0) {
                const { model: normModel, effort } = normalizeModel(model);
                usage.push({
                  seq: usage.length,
                  ts,
                  dayKey: computeDayKey(ts),
                  model: normModel,
                  modelRaw: model,
                  effort,
                  input: delta(curIn, prevInput),
                  output: delta(curOut, prevOutput),
                  cacheRead: delta(curCr, prevCacheRead),
                  cacheWrite: delta(curCw, prevCacheWrite),
                  reasoning: delta(curRe, prevReasoning),
                  total: dTotal,
                  costUsd: null,
                  durationMs: null,
                  stopReason: null,
                });
              }
              prevInput = curIn;
              prevOutput = curOut;
              prevCacheRead = curCr;
              prevCacheWrite = curCw;
              prevReasoning = curRe;
            }
            previousTotal = total;
          } else {
            const lastObj =
              info.last_token_usage && typeof info.last_token_usage === "object"
                ? (info.last_token_usage as Record<string, unknown>)
                : null;
            const last = tokenTotal(
              info.last_token_usage,
              "total_tokens",
              "input_tokens",
              "output_tokens",
            );
            addTokens(tokensByModel, model, last);
            if (last !== undefined && last > 0 && lastObj) {
              const { model: normModel, effort } = normalizeModel(model);
              usage.push({
                seq: usage.length,
                ts,
                dayKey: computeDayKey(ts),
                model: normModel,
                modelRaw: model,
                effort,
                input: nonNegInt(lastObj.input_tokens),
                output: nonNegInt(lastObj.output_tokens),
                cacheRead: nonNegInt(
                  lastObj.cached_input_tokens ?? lastObj.cache_read_input_tokens,
                ),
                cacheWrite: nonNegInt(lastObj.cache_write_input_tokens),
                reasoning: nonNegInt(
                  lastObj.reasoning_output_tokens ?? lastObj.reasoning_tokens,
                ),
                total: last,
                costUsd: null,
                durationMs: null,
                stopReason: null,
              });
            }
            previousTotal += last ?? 0;
          }
        } else if (evType === "user_message" && typeof payload.message === "string") {
          if (!isHarnessText(payload.message)) {
            fallbackEvents.push({
              role: "user",
              timestamp: ts,
              text: payload.message.trim(),
            });
          }
        } else if (
          evType === "agent_message" &&
          typeof payload.message === "string" &&
          payload.message.trim()
        ) {
          fallbackEvents.push({
            role: "assistant",
            timestamp: ts,
            text: payload.message.trim(),
            model: model ?? undefined,
          });
        }
      }
    }

    const finalMessages = messages.length > 0 ? messages : fallbackEvents;
    if (finalMessages.length === 0) return null;

    const resolvedId = externalId || extractIdFromFilename(filePath);
    const firstUser = finalMessages.find((m) => m.role === "user" && m.text.trim());
    const indexTitle = titleMap.get(resolvedId);
    const title = cleanTitle(indexTitle || firstUser?.text || resolvedId) || resolvedId;
    const startedAt = minTs ?? Math.floor(stat.mtimeMs);
    const updatedAt = maxTs ?? Math.floor(stat.mtimeMs);
    const userMessageCount = finalMessages.filter((m) => m.role === "user").length;
    const resumeCmd = cwd
      ? `cd ${shellQuote(cwd)} && codex resume ${shellQuote(resolvedId)}`
      : `codex resume ${shellQuote(resolvedId)}`;
    const { text: searchText, truncated } = buildSearchText(title, cwd, finalMessages);
    const derived = deriveSessionFields(finalMessages, tools, cwd, false, homeDir);
    const effectiveProjectName =
      projectNameFromCwd(cwd) ??
      (derived.projectRoot && !derived.projectRoot.startsWith("(")
        ? projectNameFromCwd(derived.projectRoot)
        : null);

    return {
      meta: {
        id: `codex:${resolvedId}`,
        agent: "codex",
        externalId: resolvedId,
        title,
        preview: makePreview(finalMessages),
        cwd,
        projectName: effectiveProjectName,
        gitBranch: null,
        model,
        startedAt,
        updatedAt,
        messageCount: finalMessages.length,
        userMessageCount,
        sourcePath: filePath,
        fileMtime: Math.floor(stat.mtimeMs),
        fileSize: stat.size,
        resumeCmd,
        archived: isArchived,
      },
      messages: finalMessages,
      tokensByModel,
      searchText,
      usage,
      tools,
      parentRef: null,
      projectRoot: derived.projectRoot,
      projectSource: derived.projectSource,
      firstPromptKey: derived.firstPromptKey,
      reportedCostUsd: null,
      apiDurationMs: null,
      toolDurationMs: null,
      linesAdded: null,
      linesRemoved: null,
      compactionCount,
      maxErrorStreak: derived.maxErrorStreak,
      agentVersion,
      parseStats: {
        totalLines,
        badLines,
        unknownTypes,
        truncated,
      },
      projectionRev: computeProjectionRev(rawText),
    };
  },
};
