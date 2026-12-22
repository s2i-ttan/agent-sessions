import fs from "node:fs";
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
  readJsonlLines,
  readJsonlWithStats,
  safeTimestamp,
} from "./utils.ts";

function brainRoot(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "antigravity-cli", "brain");
}

export function loadAgyWorkspaceMap(homeDir = os.homedir()): Map<string, string> {
  const map = new Map<string, string>();
  const historyPath = path.join(homeDir, ".gemini", "antigravity-cli", "history.jsonl");
  for (const raw of readJsonlLines(historyPath)) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (
      typeof o.conversationId === "string" &&
      o.conversationId &&
      typeof o.workspace === "string" &&
      o.workspace
    ) {
      map.set(o.conversationId, o.workspace);
    }
  }
  return map;
}

function extractAgyUserText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (match) {
    return match[1].trim();
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .trim();
}

function discoverDetailed(homeDir = os.homedir()): DiscoveryResult {
  const root = brainRoot(homeDir);
  if (!fs.existsSync(root)) {
    return { files: [], complete: true, dirExists: false, readErrors: 0 };
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { files: [], complete: false, dirExists: true, readErrors: 1 };
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    const transcript = path.join(
      root,
      entry.name,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    try {
      if (fs.statSync(transcript).isFile()) {
        files.push(transcript);
      }
    } catch {
      // Ignore brain dirs without a transcript.
    }
  }
  return { files, complete: true, dirExists: true, readErrors: 0 };
}

const KNOWN_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "GENERIC"]);

export const agyAdapter: AgentAdapter = {
  agent: "agy",

  watchDirs(homeDir = os.homedir()): string[] {
    return [brainRoot(homeDir)];
  },

  discoverFiles(homeDir = os.homedir()): string[] {
    return discoverDetailed(homeDir).files;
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
    const workspaceMap = context?.agyWorkspaces ?? loadAgyWorkspaceMap(homeDir);

    // Path shape: .../<brain>/<conversationId>/.system_generated/logs/transcript.jsonl
    const logsDir = path.dirname(filePath);
    const sysGenDir = path.dirname(logsDir);
    const convDir = path.dirname(sysGenDir);
    const externalId = path.basename(convDir);

    const cwd = workspaceMap.get(externalId) ?? null;
    let model: string | null = null;
    let minTs: number | null = null;
    let maxTs: number | null = null;
    const tokensByModel = new Map<string, number>();
    const usage: UsageEvent[] = [];
    const tools: ToolEvent[] = [];
    const pendingToolIndices: number[] = [];
    const messages: UnifiedMessage[] = [];
    const unknownTypes: Record<string, number> = {};

    for (const raw of records) {
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;

      const ts = safeTimestamp(o.created_at ?? o.timestamp);
      if (ts !== null) {
        if (minTs === null || ts < minTs) minTs = ts;
        if (maxTs === null || ts > maxTs) maxTs = ts;
      }

      const type = typeof o.type === "string" ? o.type : "";
      if (type && !KNOWN_TYPES.has(type)) {
        unknownTypes[type] = (unknownTypes[type] ?? 0) + 1;
      }

      if (type === "USER_INPUT") {
        const rawTextIn = typeof o.content === "string" ? o.content : "";
        const text = extractAgyUserText(rawTextIn);
        if (text) {
          messages.push({ role: "user", timestamp: ts, text });
        }
      } else if (type === "PLANNER_RESPONSE") {
        const msgModel =
          typeof o.model === "string" && o.model ? o.model : undefined;
        if (msgModel) model = msgModel;
        const total = tokenTotal(
          o,
          "total_tokens",
          "input_tokens",
          "cache_read_tokens",
          "cache_write_tokens",
          "output_tokens",
        );
        addTokens(tokensByModel, msgModel, total);

        if (total !== undefined) {
          const { model: normModel, effort } = normalizeModel(msgModel);
          usage.push({
            seq: usage.length,
            ts,
            dayKey: computeDayKey(ts),
            model: normModel,
            modelRaw: msgModel ?? null,
            effort,
            input: nonNegInt(o.input_tokens),
            output: nonNegInt(o.output_tokens),
            cacheRead: nonNegInt(o.cache_read_tokens),
            cacheWrite: nonNegInt(o.cache_write_tokens),
            reasoning: 0,
            total,
            costUsd: null,
            durationMs: null,
            stopReason: typeof o.status === "string" ? o.status : null,
          });
        }

        const text = typeof o.content === "string" ? o.content.trim() : "";
        const thinking =
          typeof o.thinking === "string" ? o.thinking.trim() : "";
        const toolCalls: ToolCall[] = [];

        if (Array.isArray(o.tool_calls)) {
          for (const tc of o.tool_calls) {
            if (!tc || typeof tc !== "object") continue;
            const rec = tc as Record<string, unknown>;
            if (typeof rec.name === "string") {
              let args: string | undefined;
              if (rec.args !== undefined) {
                try {
                  args =
                    typeof rec.args === "string"
                      ? rec.args
                      : JSON.stringify(rec.args);
                } catch {
                  args = String(rec.args);
                }
              }
              toolCalls.push({ name: rec.name, args });
              const kind = toolKind(rec.name);
              const idx = tools.length;
              tools.push({
                seq: idx,
                ts,
                name: rec.name,
                kind,
                target: extractToolTarget(rec.name, kind, args) ?? null,
                status: "unknown",
                exitCode: null,
                durationMs: null,
              });
              pendingToolIndices.push(idx);
            }
          }
        }

        if (text || thinking || toolCalls.length > 0) {
          messages.push({
            role: "assistant",
            timestamp: ts,
            text,
            thinking: thinking || undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            model: msgModel,
          });
        }
      } else if (type === "GENERIC") {
        // Agy transcripts pair tool_calls with subsequent GENERIC entries in order.
        const pendingIdx = pendingToolIndices.shift();
        if (pendingIdx !== undefined) {
          const st = typeof o.status === "string" ? o.status : "";
          tools[pendingIdx].status =
            st === "ERROR" ? "error" : st === "DONE" ? "ok" : "unknown";
        }
        const text = typeof o.content === "string" ? o.content.trim() : "";
        if (text) {
          messages.push({ role: "tool", timestamp: ts, text });
        }
      }
    }

    if (messages.length === 0) return null;

    const firstUser = messages.find((m) => m.role === "user" && m.text.trim());
    const title = cleanTitle(firstUser?.text || externalId) || externalId;
    const startedAt = minTs ?? Math.floor(stat.mtimeMs);
    const updatedAt = maxTs ?? Math.floor(stat.mtimeMs);
    const userMessageCount = messages.filter((m) => m.role === "user").length;
    const { text: searchText, truncated } = buildSearchText(title, cwd, messages);
    const derived = deriveSessionFields(messages, tools, cwd, false, homeDir);
    const effectiveProjectName =
      projectNameFromCwd(cwd) ??
      (derived.projectRoot && !derived.projectRoot.startsWith("(")
        ? projectNameFromCwd(derived.projectRoot)
        : null);

    return {
      meta: {
        id: `agy:${externalId}`,
        agent: "agy",
        externalId,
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
        resumeCmd: `# Agy conversation: ${externalId}`,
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
      reportedCostUsd: null,
      apiDurationMs: null,
      toolDurationMs: null,
      linesAdded: null,
      linesRemoved: null,
      compactionCount: 0,
      maxErrorStreak: derived.maxErrorStreak,
      agentVersion: null,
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
