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

const NOISE_TYPES = new Set([
  "last-prompt",
  "mode",
  "permission-mode",
  "session-owner",
  "atis-latch",
  "attachment",
  "file-history-snapshot",
  "api-request-shape",
  "api-request-blob",
  "api-request",
  "progress",
  "ai-title",
]);

const KNOWN_TYPES = new Set([
  ...NOISE_TYPES,
  "user",
  "assistant",
  "system",
  "cost-state",
]);

function projectsRoot(homeDir = os.homedir()): string {
  return path.join(homeDir, ".claude", "projects");
}

function isNoiseUserText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^<local-command-stdout>[\s\S]*<\/local-command-stdout>$/.test(t)) return true;
  if (/^<local-command-caveat>[\s\S]*<\/local-command-caveat>$/.test(t)) return true;
  return false;
}

function stringifyToolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") parts.push(rec.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function parseExitCode(text: string): number | null {
  const m = text.match(/Exit code[:\s]+(-?\d+)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

export const claudeAdapter: AgentAdapter = {
  agent: "claude",

  watchDirs(homeDir = os.homedir()): string[] {
    return [projectsRoot(homeDir)];
  },

  discoverFiles(homeDir = os.homedir()): string[] {
    return walkJsonlFiles(projectsRoot(homeDir), {
      skipDirs: new Set(["subagents"]),
    });
  },

  discoverFilesDetailed(homeDir = os.homedir()) {
    return walkJsonlFilesDetailed(projectsRoot(homeDir), {
      skipDirs: new Set(["subagents"]),
    });
  },

  parseFile(
    filePath: string,
    stat: { mtimeMs: number; size: number },
    context?: AdapterContext,
  ): ParsedSession | null {
    const { records, rawText, totalLines, badLines } = readJsonlWithStats(filePath);
    if (records.length === 0) return null;

    let sessionId: string | null = null;
    let aiTitle: string | null = null;
    let cwd: string | null = null;
    let gitBranch: string | null = null;
    let model: string | null = null;
    let agentVersion: string | null = null;
    let minTs: number | null = null;
    let maxTs: number | null = null;

    let reportedCostUsd: number | null = null;
    let apiDurationMs: number | null = null;
    let toolDurationMs: number | null = null;
    let linesAdded: number | null = null;
    let linesRemoved: number | null = null;
    let compactionCount = 0;
    const unknownTypes: Record<string, number> = {};

    const tokensByModel = new Map<string, number>();
    const usageByMessage = new Map<
      string | number,
      {
        model?: string;
        tokens: number;
        ts: number | null;
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        reasoning: number;
        stopReason: string | null;
      }
    >();
    const messages: UnifiedMessage[] = [];
    const tools: ToolEvent[] = [];
    const toolByUseId = new Map<string, number>();
    let lastAssistantMsgId: string | null = null;

    for (const raw of records) {
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;

      if (o.isSidechain === true) continue;

      if (typeof o.sessionId === "string" && o.sessionId) {
        sessionId = o.sessionId;
      } else if (typeof o.session_id === "string" && o.session_id && !sessionId) {
        sessionId = o.session_id;
      }
      if (typeof o.cwd === "string" && o.cwd) cwd = o.cwd;
      if (typeof o.gitBranch === "string" && o.gitBranch) gitBranch = o.gitBranch;
      if (typeof o.version === "string" && o.version) agentVersion = o.version;

      const ts = safeTimestamp(o.timestamp);
      if (ts !== null) {
        if (minTs === null || ts < minTs) minTs = ts;
        if (maxTs === null || ts > maxTs) maxTs = ts;
      }

      const type = typeof o.type === "string" ? o.type : "";
      if (type && !KNOWN_TYPES.has(type)) {
        unknownTypes[type] = (unknownTypes[type] ?? 0) + 1;
      }
      if (type === "ai-title" && typeof o.aiTitle === "string" && o.aiTitle.trim()) {
        aiTitle = o.aiTitle.trim();
        continue;
      }
      if (type === "cost-state") {
        reportedCostUsd = numOrNull(o.totalCostUSD) ?? reportedCostUsd;
        apiDurationMs = numOrNull(o.totalAPIDuration) ?? apiDurationMs;
        toolDurationMs = numOrNull(o.totalToolDuration) ?? toolDurationMs;
        linesAdded = numOrNull(o.totalLinesAdded) ?? linesAdded;
        linesRemoved = numOrNull(o.totalLinesRemoved) ?? linesRemoved;
        continue;
      }
      if (type === "system") {
        if (o.subtype === "compact_boundary") compactionCount++;
        continue;
      }
      if (NOISE_TYPES.has(type)) continue;

      const msg = o.message && typeof o.message === "object"
        ? (o.message as Record<string, unknown>)
        : null;

      if (type === "user" && msg) {
        lastAssistantMsgId = null;
        const content = msg.content;
        if (typeof content === "string") {
          if (!isNoiseUserText(content)) {
            messages.push({
              role: "user",
              timestamp: ts,
              text: content.trim(),
            });
          }
        } else if (Array.isArray(content)) {
          const textParts: string[] = [];
          const toolParts: string[] = [];
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string") {
              if (!isNoiseUserText(b.text)) textParts.push(b.text);
            } else if (b.type === "tool_result") {
              const out = stringifyToolResult(b.content);
              if (out.trim()) toolParts.push(out.trim());
              const useId =
                typeof b.tool_use_id === "string" ? b.tool_use_id : null;
              if (useId && toolByUseId.has(useId)) {
                const ev = tools[toolByUseId.get(useId)!];
                if (b.is_error === true) {
                  ev.status = "error";
                  ev.exitCode = parseExitCode(out);
                } else if (out.includes("[Request interrupted")) {
                  ev.status = "interrupted";
                } else {
                  ev.status = "ok";
                }
              }
            }
          }
          if (textParts.length > 0) {
            messages.push({
              role: "user",
              timestamp: ts,
              text: textParts.join("\n\n").trim(),
            });
          }
          if (toolParts.length > 0) {
            messages.push({
              role: "tool",
              timestamp: ts,
              text: toolParts.join("\n\n"),
            });
          }
        }
      } else if (type === "assistant" && msg) {
        const msgModel =
          (typeof msg.model === "string" && msg.model) ||
          (typeof o.requestedModel === "string" && o.requestedModel) ||
          undefined;
        if (msgModel) model = msgModel;

        const msgId = typeof msg.id === "string" ? msg.id : null;
        const rawUsage =
          msg.usage && typeof msg.usage === "object"
            ? (msg.usage as Record<string, unknown>)
            : null;
        const tokens = tokenTotal(
          msg.usage,
          "total_tokens",
          "input_tokens",
          "cache_read_input_tokens",
          "cache_creation_input_tokens",
          "output_tokens",
        );
        if (tokens !== undefined && msgModel !== "<synthetic>" && rawUsage) {
          const outDetails =
            rawUsage.output_tokens_details &&
            typeof rawUsage.output_tokens_details === "object"
              ? (rawUsage.output_tokens_details as Record<string, unknown>)
              : null;
          const key =
            msgId ||
            (typeof o.requestId === "string" && o.requestId) ||
            usageByMessage.size;
          usageByMessage.set(key, {
            model: msgModel,
            tokens,
            ts,
            input: nonNegInt(rawUsage.input_tokens),
            output: nonNegInt(rawUsage.output_tokens),
            cacheRead: nonNegInt(rawUsage.cache_read_input_tokens),
            cacheWrite: nonNegInt(rawUsage.cache_creation_input_tokens),
            reasoning: nonNegInt(outDetails?.thinking_tokens),
            stopReason:
              typeof msg.stop_reason === "string" ? msg.stop_reason : null,
          });
        }
        const content = Array.isArray(msg.content) ? msg.content : [];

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
          } else if (b.type === "tool_use" && typeof b.name === "string") {
            let args: string | undefined;
            if (b.input !== undefined) {
              try {
                args = JSON.stringify(b.input);
              } catch {
                args = String(b.input);
              }
            }
            const useId = typeof b.id === "string" ? b.id : undefined;
            toolCalls.push({ id: useId, name: b.name, args });
            const kind = toolKind(b.name);
            const idx = tools.length;
            tools.push({
              seq: idx,
              ts,
              name: b.name,
              kind,
              target: extractToolTarget(b.name, kind, args) ?? null,
              status: "unknown",
              exitCode: null,
              durationMs: null,
            });
            if (useId) toolByUseId.set(useId, idx);
          }
        }

        const joinedText = textParts.join("\n\n").trim();
        const joinedThinking = thinkingParts.join("\n\n").trim();

        if (!joinedText && !joinedThinking && toolCalls.length === 0) {
          continue;
        }

        const prev = messages[messages.length - 1];
        if (
          msgId &&
          lastAssistantMsgId === msgId &&
          prev &&
          prev.role === "assistant"
        ) {
          if (joinedText) {
            prev.text = prev.text ? `${prev.text}\n\n${joinedText}` : joinedText;
          }
          if (joinedThinking) {
            prev.thinking = prev.thinking
              ? `${prev.thinking}\n\n${joinedThinking}`
              : joinedThinking;
          }
          if (toolCalls.length > 0) {
            prev.toolCalls = [...(prev.toolCalls ?? []), ...toolCalls];
          }
          if (ts !== null) prev.timestamp = ts;
          if (msgModel) prev.model = msgModel;
        } else {
          messages.push({
            role: "assistant",
            timestamp: ts,
            text: joinedText,
            thinking: joinedThinking || undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            model: msgModel,
          });
          lastAssistantMsgId = msgId;
        }
      }
    }

    if (messages.length === 0) return null;

    const usage: UsageEvent[] = [];
    for (const u of usageByMessage.values()) {
      addTokens(tokensByModel, u.model, u.tokens);
      const { model: normModel, effort } = normalizeModel(u.model);
      usage.push({
        seq: usage.length,
        ts: u.ts,
        dayKey: computeDayKey(u.ts),
        model: normModel,
        modelRaw: u.model ?? null,
        effort,
        input: u.input,
        output: u.output,
        cacheRead: u.cacheRead,
        cacheWrite: u.cacheWrite,
        reasoning: u.reasoning,
        total: u.tokens,
        costUsd: null,
        durationMs: null,
        stopReason: u.stopReason,
      });
    }

    const externalId = sessionId || path.basename(filePath, ".jsonl");
    const firstUser = messages.find((m) => m.role === "user" && m.text.trim());
    const rawTitle = aiTitle || firstUser?.text || externalId;
    const title = cleanTitle(rawTitle) || externalId;
    const startedAt = minTs ?? Math.floor(stat.mtimeMs);
    const updatedAt = maxTs ?? Math.floor(stat.mtimeMs);
    const userMessageCount = messages.filter((m) => m.role === "user").length;
    const resumeCmd = cwd
      ? `cd ${shellQuote(cwd)} && claude --resume ${shellQuote(externalId)}`
      : `claude --resume ${shellQuote(externalId)}`;
    const homeDir = context?.homeDir ?? os.homedir();
    const { text: searchText, truncated } = buildSearchText(title, cwd, messages);
    const derived = deriveSessionFields(messages, tools, cwd, false, homeDir);
    const effectiveProjectName =
      projectNameFromCwd(cwd) ??
      (derived.projectRoot && !derived.projectRoot.startsWith("(")
        ? projectNameFromCwd(derived.projectRoot)
        : null);

    return {
      meta: {
        id: `claude:${externalId}`,
        agent: "claude",
        externalId,
        title,
        preview: makePreview(messages),
        cwd,
        projectName: effectiveProjectName,
        gitBranch,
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
      parentRef: null,
      projectRoot: derived.projectRoot,
      projectSource: derived.projectSource,
      firstPromptKey: derived.firstPromptKey,
      reportedCostUsd,
      apiDurationMs,
      toolDurationMs,
      linesAdded,
      linesRemoved,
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
