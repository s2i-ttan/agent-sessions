import readline from "node:readline";
import { readJsonlLines } from "./adapters/utils.ts";
import { getFiles, getModels, getOverview, getTools } from "./analytics.ts";
import { defaultDbPath, SessionDb } from "./db.ts";
import { exportSessionMarkdown, exportTurnMarkdown } from "./export.ts";
import { SessionIndexer } from "./indexer.ts";
import { savedPiBranch, searchMessages as searchPiMessages } from "./pi-history.ts";
import { redactSecrets } from "./taxonomy.ts";
import type { AgentKind, UnifiedMessage } from "./types.ts";
import { defaultUserDbPath, UserDb } from "./user-db.ts";

const VALID_AGENTS = new Set<AgentKind>(["claude", "codex", "pi", "agy"]);

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const TOOLS = [
  {
    name: "list_sessions",
    description:
      "List recent local coding agent sessions (Pi, Codex, Claude Code, Agy) sorted by latest update time or cost.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          enum: ["claude", "codex", "pi", "agy"],
          description: "Optional filter by coding agent.",
        },
        project: {
          type: "string",
          description: "Optional project name or full directory path.",
        },
        from: {
          type: "number",
          description: "Optional start timestamp (epoch ms).",
        },
        to: {
          type: "number",
          description: "Optional end timestamp (epoch ms).",
        },
        includeChildren: {
          type: "boolean",
          description: "Include child sub-sessions (default false).",
        },
        sort: {
          type: "string",
          enum: ["updated", "cost"],
          description: "Sort order (default updated).",
        },
        starredOnly: {
          type: "boolean",
          description: "Only return starred sessions.",
        },
        tag: {
          type: "string",
          description: "Optional user annotation tag filter.",
        },
        limit: {
          type: "number",
          description: "Maximum sessions to return (default 20, max 100).",
        },
      },
    },
  },
  {
    name: "search_sessions",
    description:
      "Full-text search across local sessions from Pi, Codex, Claude Code, and Agy (supports English and CJK with trigram acceleration).",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Space-separated keywords in any order. All must match.",
        },
        agent: {
          type: "string",
          enum: ["claude", "codex", "pi", "agy"],
          description: "Optional filter by coding agent.",
        },
        project: {
          type: "string",
          description: "Optional project name or full directory path.",
        },
        limit: {
          type: "number",
          description: "Maximum sessions to return (default 15, max 100).",
        },
      },
    },
  },
  {
    name: "search_messages",
    description:
      "Search visible messages and tool outputs in one session from any agent (Pi uses its last saved branch; others use indexed m:<index> IDs). Give query OR entryId; pass nextOffset to continue.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Session ID from list_sessions or search_sessions.",
        },
        query: {
          type: "string",
          maxLength: 256,
          description: "Literal text, newest matches first.",
        },
        entryId: {
          type: "string",
          maxLength: 128,
          description: "Read a match or its neighbor by entryId, olderEntryId or newerEntryId.",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Matches to skip, or character offset for entryId.",
        },
      },
    },
  },
  {
    name: "read_session",
    description:
      "Read a session transcript or a single turn formatted as clean, redacted Markdown for cross-agent handoff.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Session ID returned by list_sessions or search_sessions.",
        },
        mode: {
          type: "string",
          enum: ["handoff", "full"],
          description:
            "handoff returns Smart Handoff v2; full includes thinking and tool outputs (default handoff).",
        },
        turn: {
          type: "object",
          properties: {
            seq: { type: "integer", minimum: 0 },
            rev: { type: "string" },
          },
          required: ["seq"],
          description: "Optional single-turn locator (mutually exclusive with mode='full').",
        },
        fromSeq: {
          type: "integer",
          minimum: 0,
          description: "Optional start message index.",
        },
        toSeq: {
          type: "integer",
          minimum: 0,
          description: "Optional end message index (inclusive).",
        },
        maxChars: {
          type: "number",
          description: "Maximum characters to return (default 20000).",
        },
      },
    },
  },
  {
    name: "find_prompts",
    description:
      "Find historical user prompts across agents with short snippets and TurnRef ({ sessionId, seq, rev }). Provide at least query or project.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        project: { type: "string" },
        agent: { type: "string", enum: ["claude", "codex", "pi", "agy"] },
        from: { type: "number" },
        to: { type: "number" },
        includeNoise: { type: "boolean" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "find_sessions_by_file",
    description:
      "Find sessions that read, edited, or wrote a given file path or prefix.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Exact file path or prefix." },
        prefix: { type: "boolean", description: "Match by path prefix instead of exact path." },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "get_project_context",
    description:
      "Bundle recent cross-agent project context: recent sessions, top modified files, recent failing commands, starred/noted sessions, and recent substantive prompts (redacted).",
    inputSchema: {
      type: "object",
      required: ["project"],
      properties: {
        project: { type: "string", description: "Project name or absolute root path." },
        days: { type: "number", description: "Lookback window in days (default 30)." },
        limit: { type: "number", description: "Maximum items per section (default 10)." },
      },
    },
  },
  {
    name: "get_usage_summary",
    description:
      "Summarize reported cost, cost coverage, token breakdown, cache hit rate, models, and tool error overview.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "number" },
        to: { type: "number" },
        agent: { type: "string", enum: ["claude", "codex", "pi", "agy"] },
        project: { type: "string" },
      },
    },
  },
];

const dbPath = defaultDbPath();
const db = new SessionDb(dbPath);
const userDb = new UserDb(dbPath === ":memory:" ? db.db : defaultUserDbPath(dbPath));
const indexer = new SessionIndexer(db, process.env.AGENT_SESSIONS_HOME, userDb);
let pendingScanTimer: ReturnType<typeof setTimeout> | null = null;

function ensureFreshScan(): void {
  if (!db.hasAnySessions()) {
    indexer.scanAll();
    return;
  }
  if (Date.now() - indexer.lastScanAt > 15_000 && !pendingScanTimer) {
    pendingScanTimer = setTimeout(() => {
      pendingScanTimer = null;
      void indexer.scanAllAsync().catch(() => {});
    }, 50);
    pendingScanTimer.unref();
  }
}

function writeResponse(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
}

function searchGenericMessages(
  messages: readonly UnifiedMessage[],
  args: { query?: unknown; entryId?: unknown; offset?: unknown },
) {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const entryId = typeof args.entryId === "string" ? args.entryId.trim() : "";
  const offset = args.offset ?? 0;
  if (!!query === !!entryId || query.length > 256 || entryId.length > 128) {
    throw new Error("Provide either a query (1-256 characters) or an entryId");
  }
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("offset must be a non-negative integer");
  }

  const targetIndex = entryId ? /^m:(\d+)$/.exec(entryId)?.[1] : undefined;
  if (entryId && targetIndex === undefined) {
    return { matches: [] };
  }

  const visible: Array<{ entryId: string; role: string; text: string }> = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const parts = [m.text];
    if (m.toolCalls?.length) {
      for (const tc of m.toolCalls) {
        parts.push(`[toolCall:${tc.name}] ${tc.args ?? ""}`);
      }
    }
    const text = parts.filter(Boolean).join("\n").trim();
    if (text) {
      visible.push({ entryId: `m:${i}`, role: m.role, text });
    }
  }

  const needle = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const matches = [];
  let skipped = 0;

  for (let i = visible.length - 1; i >= 0; i--) {
    const item = visible[i];
    if (entryId && item.entryId !== entryId) continue;
    const hit = entryId ? offset : item.text.search(needle);
    if (hit < 0 || hit >= item.text.length) continue;
    if (!entryId && skipped++ < offset) continue;
    if (matches.length === 5) return { matches, nextOffset: offset + 5 };
    let start = entryId ? offset : Math.max(0, hit - 300);
    if (start && /[\uDC00-\uDFFF]/.test(item.text[start])) start--;
    let end = Math.min(start + (entryId ? 6000 : 1000), item.text.length);
    if (end < item.text.length && /[\uD800-\uDBFF]/.test(item.text[end - 1])) end--;
    matches.push({
      entryId: item.entryId,
      role: item.role,
      offset: start,
      text: redactSecrets(item.text.slice(start, end)),
      length: item.text.length,
      newerEntryId: i + 1 < visible.length ? visible[i + 1].entryId : undefined,
      olderEntryId: i - 1 >= 0 ? visible[i - 1].entryId : undefined,
    });
    if (entryId) return { matches, nextOffset: end < item.text.length ? end : undefined };
  }
  return { matches };
}

function stripMarkers(s: string | undefined): string | undefined {
  return s?.replaceAll("[[H]]", "").replaceAll("[[/H]]", "");
}

function parseAgent(val: unknown): AgentKind | undefined {
  const s = typeof val === "string" ? val : "";
  return VALID_AGENTS.has(s as AgentKind) ? (s as AgentKind) : undefined;
}

function okJson(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errText(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function handleToolCall(
  name: string,
  args: Record<string, unknown>,
): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  ensureFreshScan();

  if (name === "list_sessions") {
    const agent = parseAgent(args.agent);
    const project = typeof args.project === "string" ? args.project : undefined;
    const from = typeof args.from === "number" ? args.from : undefined;
    const to = typeof args.to === "number" ? args.to : undefined;
    const includeChildren = args.includeChildren === true;
    const sort = args.sort === "cost" ? "cost" : "updated";
    const starredOnly = args.starredOnly === true;
    const tag = typeof args.tag === "string" ? args.tag.trim() : "";
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(args.limit, 1), 100) : 20;

    let onlyIds: string[] | undefined;
    if (starredOnly) onlyIds = userDb.getStarredIds();
    if (tag) {
      const tagged = new Set(userDb.getIdsByTag(tag));
      onlyIds = onlyIds ? onlyIds.filter((id) => tagged.has(id)) : [...tagged];
    }

    const { items, total } = db.querySessions({
      agent,
      project,
      from,
      to,
      includeChildren,
      sort,
      onlyIds,
      limit,
    });

    const compact = items.map((s) => ({
      id: s.id,
      agent: s.agent,
      title: redactSecrets(s.title),
      projectName: s.projectName,
      cwd: s.cwd,
      updatedAt: new Date(s.updatedAt).toISOString(),
      messageCount: s.messageCount,
      childCount: s.childCount ?? 0,
      costUsd: s.costUsd ?? null,
      toolErrors: s.toolErrors ?? 0,
      resumeCmd: s.resumeCmd,
    }));

    return okJson({ total, sessions: compact });
  }

  if (name === "search_sessions") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return errText("Missing required argument: query");
    const agent = parseAgent(args.agent);
    const project = typeof args.project === "string" ? args.project : undefined;
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(args.limit, 1), 100) : 15;

    const { items, total } = db.querySessions({ q: query, agent, project, limit, sort: "relevance" });
    const compact = items.map((s) => ({
      id: s.id,
      agent: s.agent,
      title: redactSecrets(s.title),
      preview: redactSecrets(s.preview),
      matchSnippet: redactSecrets(stripMarkers(s.matchSnippet) ?? ""),
      projectName: s.projectName,
      cwd: s.cwd,
      updatedAt: new Date(s.updatedAt).toISOString(),
      messageCount: s.messageCount,
    }));
    return okJson({ total, sessions: compact });
  }

  if (name === "search_messages") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    const meta = id ? db.getById(id) : null;
    if (!meta) return errText("Expected an indexed session ID");
    if (meta.agent === "pi") {
      const branch = savedPiBranch(readJsonlLines(meta.sourcePath), meta.externalId);
      const raw = searchPiMessages(branch, args);
      const matches = raw.matches.map((m) => ({ ...m, text: redactSecrets(m.text) }));
      return { content: [{ type: "text", text: JSON.stringify({ ...raw, matches }) }] };
    }
    const detail = indexer.getSessionDetail(id);
    if (!detail) return errText(`Session not found: ${id}`);
    const result = searchGenericMessages(detail.messages, args);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  if (name === "read_session") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) return errText("Missing required argument: id");
    const mode = args.mode === "full" ? "full" : "handoff";
    const maxChars =
      typeof args.maxChars === "number" && args.maxChars > 0
        ? args.maxChars
        : 20_000;

    if (args.turn && typeof args.turn === "object") {
      if (args.mode === "full") {
        return errText("turn and mode='full' are mutually exclusive");
      }
      const turnArg = args.turn as Record<string, unknown>;
      const seq = typeof turnArg.seq === "number" ? turnArg.seq : NaN;
      const rev = typeof turnArg.rev === "string" ? turnArg.rev : undefined;
      const res = indexer.getTurn({ sessionId: id, seq, rev });
      if (!res.ok) {
        return errText(
          res.currentRev
            ? JSON.stringify({ error: res.error, currentRev: res.currentRev })
            : res.error,
        );
      }
      return { content: [{ type: "text", text: exportTurnMarkdown(res.turn, maxChars, true) }] };
    }

    const detail = indexer.getSessionDetail(id, { includeParsed: true });
    if (!detail) return errText(`Session not found: ${id}`);

    const fromSeq =
      typeof args.fromSeq === "number" && Number.isSafeInteger(args.fromSeq) && args.fromSeq >= 0
        ? args.fromSeq
        : 0;
    const toSeq =
      typeof args.toSeq === "number" && Number.isSafeInteger(args.toSeq) && args.toSeq >= fromSeq
        ? args.toSeq + 1
        : undefined;
    const messages =
      fromSeq > 0 || toSeq !== undefined
        ? detail.messages.slice(fromSeq, toSeq)
        : detail.messages;

    const md = exportSessionMarkdown(detail.session, messages, mode, maxChars, {
      tools: detail.parsed?.tools,
      metrics: detail.metrics,
      annotation: detail.annotation,
      redact: true,
    });
    return { content: [{ type: "text", text: md }] };
  }

  if (name === "find_prompts") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const project = typeof args.project === "string" ? args.project.trim() : "";
    if (!query && !project) {
      return errText("Provide at least query or project");
    }
    const agent = parseAgent(args.agent);
    const from = typeof args.from === "number" ? args.from : undefined;
    const to = typeof args.to === "number" ? args.to : undefined;
    const includeNoise = args.includeNoise === true;
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(args.limit, 1), 100) : 20;

    const res = db.queryPrompts({
      q: query || undefined,
      project: project || undefined,
      agent,
      from,
      to,
      kind: includeNoise ? "all" : "substantive",
      limit,
      topLimit: 10,
    });
    return okJson({
      total: res.total,
      prompts: res.items.map((p) => ({
        text: redactSecrets(p.text.slice(0, 300)),
        kind: p.kind,
        tag: p.tag,
        agent: p.agent,
        projectName: p.projectName,
        sessionTitle: redactSecrets(p.sessionTitle),
        createdAt: new Date(p.createdAt).toISOString(),
        turnRef: { sessionId: p.sessionId, seq: p.seq, rev: p.rev },
      })),
    });
  }

  if (name === "find_sessions_by_file") {
    const filePath = typeof args.path === "string" ? args.path.trim() : "";
    if (!filePath) return errText("Missing required argument: path");
    const isPrefix = args.prefix === true;
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(args.limit, 1), 100) : 20;
    const res = getFiles(db, isPrefix ? { prefix: filePath, limit } : { path: filePath, limit });
    return okJson(res);
  }

  if (name === "get_project_context") {
    const project = typeof args.project === "string" ? args.project.trim() : "";
    if (!project) return errText("Missing required argument: project");
    const days = typeof args.days === "number" && args.days > 0 ? args.days : 30;
    const limit = typeof args.limit === "number" ? Math.min(Math.max(args.limit, 1), 30) : 10;
    const from = Date.now() - days * 86_400_000;

    const recent = db.querySessions({ project, from, limit });
    const files = getFiles(db, { project, from, limit: 10 });
    const tools = getTools(db, { project, from });
    const prompts = db.queryPrompts({ project, from, kind: "substantive", limit });

    const allInProject = db.querySessions({ project, limit: 100 });
    const anns = userDb.getAnnotations(allInProject.items.map((s) => s.id));
    const highlighted = allInProject.items
      .filter((s) => {
        const a = anns.get(s.id);
        return a && (a.starred || a.note.trim());
      })
      .slice(0, limit)
      .map((s) => {
        const a = anns.get(s.id)!;
        return {
          id: s.id,
          agent: s.agent,
          title: redactSecrets(s.title),
          starred: a.starred,
          tags: a.tags,
          note: redactSecrets(a.note),
          updatedAt: new Date(s.updatedAt).toISOString(),
        };
      });

    return okJson({
      project,
      windowDays: days,
      recentSessions: recent.items.map((s) => ({
        id: s.id,
        agent: s.agent,
        title: redactSecrets(s.title),
        preview: redactSecrets(s.preview),
        updatedAt: new Date(s.updatedAt).toISOString(),
        costUsd: s.costUsd ?? null,
        toolErrors: s.toolErrors ?? 0,
      })),
      topModifiedFiles: (files.files ?? [])
        .filter((f) => f.edits + f.writes > 0)
        .slice(0, 10),
      recentFailingTargets: tools.topFailingTargets.slice(0, 10),
      starredOrNotedSessions: highlighted,
      recentPrompts: prompts.items.map((p) => ({
        text: redactSecrets(p.text.slice(0, 240)),
        agent: p.agent,
        createdAt: new Date(p.createdAt).toISOString(),
        turnRef: { sessionId: p.sessionId, seq: p.seq, rev: p.rev },
      })),
    });
  }

  if (name === "get_usage_summary") {
    const filter = {
      from: typeof args.from === "number" ? args.from : undefined,
      to: typeof args.to === "number" ? args.to : undefined,
      agent: parseAgent(args.agent),
      project: typeof args.project === "string" ? args.project.trim() || undefined : undefined,
    };
    const overview = getOverview(db, filter);
    const models = getModels(db, filter);
    const tools = getTools(db, filter);
    return okJson({
      overview: {
        topLevelSessions: overview.topLevelSessions,
        childSessions: overview.childSessions,
        substantivePrompts: overview.substantivePrompts,
        reportedCostUsd: overview.reportedCostUsd,
        costCoveragePct: overview.costCoveragePct,
        tokens: overview.tokens,
        cacheHitRatePct: overview.cacheHitRatePct,
        toolCalls: overview.toolCalls,
        toolErrors: overview.toolErrors,
        toolErrorRatePct: overview.toolErrorRatePct,
      },
      models: models.models.slice(0, 15),
      topFailingTargets: tools.topFailingTargets.slice(0, 10),
    });
  }

  return errText(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    return;
  }

  const id = req.id;
  const method = req.method ?? "";
  const isNotification = id === undefined || id === null;

  if (method === "notifications/initialized") return;

  if (method === "initialize") {
    const reqProto =
      typeof req.params?.protocolVersion === "string"
        ? req.params.protocolVersion
        : "2024-11-05";
    writeResponse({
      id,
      result: {
        protocolVersion: reqProto,
        capabilities: { tools: {} },
        serverInfo: { name: "agent-sessions", version: "2.0.0" },
      },
    });
    return;
  }

  if (method === "ping") {
    if (!isNotification) writeResponse({ id, result: {} });
    return;
  }

  if (method === "tools/list") {
    writeResponse({ id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const toolName = typeof req.params?.name === "string" ? req.params.name : "";
    const toolArgs =
      req.params?.arguments && typeof req.params.arguments === "object"
        ? (req.params.arguments as Record<string, unknown>)
        : {};
    try {
      const result = handleToolCall(toolName, toolArgs);
      writeResponse({ id, result });
    } catch (err) {
      writeResponse({
        id,
        result: errText(err instanceof Error ? err.message : String(err)),
      });
    }
    return;
  }

  if (!isNotification) {
    writeResponse({
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
});

rl.on("close", () => {
  userDb.close();
  db.close();
  process.exit(0);
});
