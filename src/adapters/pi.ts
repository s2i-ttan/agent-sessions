import os from "node:os";
import path from "node:path";
import { resolvePiVisibleEntries } from "../pi-history.ts";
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
  ParsedSession,
  ToolCall,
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
  readJsonlWithStats,
  safeTimestamp,
  shellQuote,
  walkJsonlFiles,
  walkJsonlFilesDetailed,
} from "./utils.ts";

function sessionsRoot(homeDir = os.homedir()): string {
  return path.join(homeDir, ".pi", "agent", "sessions");
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join("\n\n");
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

const KNOWN_TYPES = new Set([
  "session",
  "model_change",
  "thinking_level_change",
  "compaction",
  "message",
  "context_edit",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "session_info",
]);

export const piAdapter: AgentAdapter = {
  agent: "pi",

  watchDirs(homeDir = os.homedir()): string[] {
    return [sessionsRoot(homeDir)];
  },

  discoverFiles(homeDir = os.homedir()): string[] {
    return walkJsonlFiles(sessionsRoot(homeDir));
  },

  discoverFilesDetailed(homeDir = os.homedir()) {
    return walkJsonlFilesDetailed(sessionsRoot(homeDir));
  },

  parseFile(
    filePath: string,
    stat: { mtimeMs: number; size: number },
    context?: AdapterContext,
  ): ParsedSession | null {
    const { records, rawText, totalLines, badLines } = readJsonlWithStats(filePath);
    if (records.length === 0) return null;

    let externalId: string | null = null;
    let cwd: string | null = null;
    let model: string | null = null;
    let parentRef: string | null = null;
    let agentVersion: string | null = null;
    let minTs: number | null = null;
    let maxTs: number | null = null;
    const unknownTypes: Record<string, number> = {};

    const tokensByModel = new Map<string, number>();
    const usage: UsageEvent[] = [];
    let reportedCostSum = 0;
    let hasCost = false;
    let usageModel: string | null = null;
    let currentThinkingLevel: string | null = null;

    // Pass 1: metadata + full-file usage so historical token/cost totals are never dropped.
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
      if (type === "session") {
        if (typeof o.id === "string" && o.id) externalId = o.id;
        if (typeof o.cwd === "string" && o.cwd) cwd = o.cwd;
        if (typeof o.parentSession === "string" && o.parentSession) {
          parentRef = o.parentSession;
        }
        if (o.version !== undefined && o.version !== null) {
          agentVersion = String(o.version);
        }
        continue;
      }
      if (type === "model_change" && typeof o.modelId === "string" && o.modelId) {
        usageModel = o.modelId;
        continue;
      }
      if (
        type === "thinking_level_change" &&
        typeof o.thinkingLevel === "string" &&
        o.thinkingLevel
      ) {
        currentThinkingLevel = o.thinkingLevel;
        continue;
      }
      if (type === "message" && o.message && typeof o.message === "object") {
        const msg = o.message as Record<string, unknown>;
        if (msg.role === "assistant") {
          const msgModel =
            typeof msg.model === "string" && msg.model
              ? msg.model
              : usageModel ?? undefined;
          if (typeof msg.model === "string" && msg.model) usageModel = msg.model;

          const total = tokenTotal(
            msg.usage,
            "totalTokens",
            "input",
            "output",
            "cacheRead",
            "cacheWrite",
          );
          addTokens(tokensByModel, msgModel, total);

          const u =
            msg.usage && typeof msg.usage === "object"
              ? (msg.usage as Record<string, unknown>)
              : null;
          if (u && total !== undefined) {
            const costObj =
              u.cost && typeof u.cost === "object"
                ? (u.cost as Record<string, unknown>)
                : null;
            const costUsd = numOrNull(costObj?.total);
            if (costUsd !== null) {
              reportedCostSum += costUsd;
              hasCost = true;
            }
            const { model: normModel, effort: modelEffort } = normalizeModel(msgModel);
            const effort =
              (typeof msg.thinkingLevel === "string" && msg.thinkingLevel) ||
              currentThinkingLevel ||
              modelEffort;
            const msgTs = safeTimestamp(msg.timestamp) ?? ts;
            usage.push({
              seq: usage.length,
              ts: msgTs,
              dayKey: computeDayKey(msgTs),
              model: normModel,
              modelRaw: msgModel ?? null,
              effort,
              input: nonNegInt(u.input),
              output: nonNegInt(u.output),
              cacheRead: nonNegInt(u.cacheRead),
              cacheWrite: nonNegInt(u.cacheWrite),
              reasoning: nonNegInt(u.reasoning),
              total,
              costUsd,
              durationMs: numOrNull(msg.durationMs),
              stopReason: typeof msg.stopReason === "string" ? msg.stopReason : null,
            });
          }
        }
      }
    }

    const resolvedId = externalId || path.basename(filePath, ".jsonl");
    const resolved = resolvePiVisibleEntries(records, externalId ?? undefined);
    const messages: UnifiedMessage[] = [];
    const tools: ToolEvent[] = [];
    const toolByCallId = new Map<string, number>();
    let compactionCount = 0;

    if (resolved.parseError) {
      messages.push({
        role: "summary",
        timestamp: minTs,
        text: `Pi session history could not be verified (${resolved.parseError}).`,
      });
    } else {
      for (const e of resolved.entries) {
        const ts = safeTimestamp(e.timestamp);
        if (e.type === "model_change") {
          if (typeof e.modelId === "string" && e.modelId) model = e.modelId;
          continue;
        }
        if (e.type === "compaction") {
          compactionCount++;
          if (typeof e.summary === "string" && e.summary.trim()) {
            messages.push({
              role: "summary",
              timestamp: ts,
              text: e.summary.trim(),
            });
          }
          continue;
        }
        if (e.type !== "message" || !e.message || typeof e.message !== "object") {
          continue;
        }
        const msg = e.message;
        const role = typeof msg.role === "string" ? msg.role : "";
        const msgTs = safeTimestamp(msg.timestamp) ?? ts;
        if (role === "system" || role === "developer" || msg.toolsAdded) {
          continue;
        }
        if (msg.toolName === "search_messages") {
          continue;
        }

        const hasEdit = resolved.edits.has(e.id);
        const rawContent = hasEdit ? resolved.edits.get(e.id) : msg.content;
        if (hasEdit && (rawContent === null || rawContent === undefined)) {
          continue;
        }

        if (role === "user") {
          const text = extractTextBlocks(rawContent);
          if (text) {
            messages.push({ role: "user", timestamp: msgTs, text });
          }
        } else if (role === "assistant") {
          const msgModel =
            typeof msg.model === "string" && msg.model ? msg.model : model ?? undefined;
          if (typeof msg.model === "string" && msg.model) model = msg.model;

          const content = Array.isArray(rawContent) ? rawContent : [];
          const textParts: string[] = [];
          const thinkingParts: string[] = [];
          const toolCalls: ToolCall[] = [];

          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
              textParts.push(b.text);
            } else if (
              b.type === "thinking" &&
              typeof b.thinking === "string" &&
              b.thinking.trim()
            ) {
              thinkingParts.push(b.thinking);
            } else if (b.type === "toolCall" && typeof b.name === "string") {
              let args: string | undefined;
              if (b.arguments !== undefined) {
                try {
                  args =
                    typeof b.arguments === "string"
                      ? b.arguments
                      : JSON.stringify(b.arguments);
                } catch {
                  args = String(b.arguments);
                }
              }
              const callId = typeof b.id === "string" ? b.id : undefined;
              toolCalls.push({ id: callId, name: b.name, args });
              const kind = toolKind(b.name);
              const idx = tools.length;
              tools.push({
                seq: idx,
                ts: msgTs,
                name: b.name,
                kind,
                target: extractToolTarget(b.name, kind, args) ?? null,
                status: "unknown",
                exitCode: null,
                durationMs: null,
              });
              if (callId) toolByCallId.set(callId, idx);
            }
          }

          const text = textParts.join("\n\n").trim();
          const thinking = thinkingParts.join("\n\n").trim();
          if (text || thinking || toolCalls.length > 0) {
            messages.push({
              role: "assistant",
              timestamp: msgTs,
              text,
              thinking: thinking || undefined,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
              model: msgModel,
            });
          }
        } else if (role === "toolResult") {
          const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
          const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : null;
          if (callId && toolByCallId.has(callId)) {
            const ev = tools[toolByCallId.get(callId)!];
            ev.status = msg.isError === true ? "error" : "ok";
            ev.durationMs = numOrNull(msg.durationMs);
          }
          const text = extractTextBlocks(rawContent);
          if (text) {
            messages.push({
              role: "tool",
              timestamp: msgTs,
              text: `[${toolName}] ${text}`,
            });
          }
        }
      }
    }

    if (messages.length === 0) return null;
    if (!model) model = usageModel;

    const firstUser = messages.find((m) => m.role === "user" && m.text.trim());
    const title = cleanTitle(firstUser?.text || resolvedId) || resolvedId;
    const startedAt = minTs ?? Math.floor(stat.mtimeMs);
    const updatedAt = maxTs ?? Math.floor(stat.mtimeMs);
    const userMessageCount = messages.filter((m) => m.role === "user").length;
    const resumeCmd = cwd
      ? `cd ${shellQuote(cwd)} && pi --session ${shellQuote(filePath)}`
      : `pi --session ${shellQuote(filePath)}`;
    const homeDir = context?.homeDir ?? os.homedir();
    const { text: searchText, truncated } = buildSearchText(title, cwd, messages);
    const derived = deriveSessionFields(
      messages,
      tools,
      cwd,
      Boolean(parentRef),
      homeDir,
    );
    const projectionRev = computeProjectionRev(rawText);
    const reportedCostUsd = hasCost ? reportedCostSum : null;
    const effectiveProjectName =
      projectNameFromCwd(cwd) ??
      (derived.projectRoot && !derived.projectRoot.startsWith("(")
        ? projectNameFromCwd(derived.projectRoot)
        : null);

    return {
      meta: {
        id: `pi:${resolvedId}`,
        agent: "pi",
        externalId: resolvedId,
        title,
        preview: makePreview(messages),
        cwd,
        projectName: effectiveProjectName,
        gitBranch: null,
        model,
        startedAt,
        updatedAt,
        messageCount: messages.length,
        userMessageCount,
        sourcePath: filePath,
        fileMtime: Math.floor(stat.mtimeMs),
        fileSize: stat.size,
        resumeCmd,
        archived: false,
      },
      messages,
      tokensByModel,
      searchText,
      usage,
      tools,
      parentRef,
      projectRoot: derived.projectRoot,
      projectSource: derived.projectSource,
      firstPromptKey: derived.firstPromptKey,
      reportedCostUsd,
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
        branchVerified: resolved.branchVerified,
        ...(resolved.parseError ? { parseError: resolved.parseError } : {}),
      },
      projectionRev,
    };
  },
};
