import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { classifyPrompt, PARSER_VERSION } from "./taxonomy.ts";
import type {
  AgentKind,
  ParsedSession,
  ParseStats,
  ProjectSource,
  PromptEntry,
  PromptKind,
  PromptQuery,
  SessionMetrics,
  SessionMeta,
  SessionQuery,
  SessionStats,
  TopPrompt,
  UnifiedMessage,
} from "./types.ts";

export { PARSER_VERSION };

export function defaultDbPath(): string {
  return (
    process.env.AGENT_SESSIONS_DB ||
    path.join(os.homedir(), ".local", "share", "agent-sessions", "index.db")
  );
}

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*():^]/g, "").trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

function buildTrigramQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length >= 3);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

function hasCjk(s: string): boolean {
  return /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/.test(s);
}

function sanitizeSentinels(text: string): string {
  return text
    .replaceAll("[[H]]", "")
    .replaceAll("[[/H]]", "")
    .replaceAll("\uE000", "")
    .replaceAll("\uE001", "");
}

export function buildMatchSnippet(source: string, query: string): string {
  const clean = sanitizeSentinels(source).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const q = query.trim();
  if (!q) return clean.slice(0, 160);
  const lowerClean = clean.toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  let hit = lowerClean.indexOf(q.toLowerCase());
  let matchLen = q.length;
  if (hit < 0) {
    for (const term of terms) {
      const idx = lowerClean.indexOf(term.toLowerCase());
      if (idx >= 0) {
        hit = idx;
        matchLen = term.length;
        break;
      }
    }
  }
  if (hit < 0) {
    return clean.slice(0, 160);
  }
  const start = Math.max(0, hit - 60);
  const end = Math.min(clean.length, hit + matchLen + 60);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return (
    prefix +
    clean.slice(start, hit) +
    "[[H]]" +
    clean.slice(hit, hit + matchLen) +
    "[[/H]]" +
    clean.slice(hit + matchLen, end) +
    suffix
  );
}

export type EnumeratedPrompt = {
  seq: number;
  messageIndex: number;
  cleaned: string;
  normText: string;
  kind: PromptKind;
  tag: string | null;
  createdAt: number;
};

// Shared by upsertSession() and indexer.getTurn() so prompt seq numbers never drift.
export function enumeratePrompts(
  messages: readonly UnifiedMessage[],
  meta: Pick<SessionMeta, "startedAt" | "updatedAt">,
  isChildSession = false,
): EnumeratedPrompt[] {
  const out: EnumeratedPrompt[] = [];
  let seq = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "user") continue;
    const { cleaned, normText, kind, tag } = classifyPrompt(msg.text, isChildSession);
    if (!cleaned || !normText) continue;
    out.push({
      seq: seq++,
      messageIndex: i,
      cleaned,
      normText,
      kind,
      tag,
      createdAt: msg.timestamp ?? meta.startedAt ?? meta.updatedAt,
    });
  }
  return out;
}

type DbSessionRow = {
  id: string;
  agent: AgentKind;
  external_id: string;
  title: string;
  preview: string;
  cwd: string | null;
  project_name: string | null;
  git_branch: string | null;
  model: string | null;
  started_at: number;
  updated_at: number;
  message_count: number;
  user_message_count: number;
  source_path: string;
  file_mtime: number;
  file_size: number;
  resume_cmd: string;
  archived: number;
  tokens_by_model?: string | null;
  parser_version?: number | null;
  projection_rev?: string | null;
  parent_ref?: string | null;
  project_root?: string | null;
  project_source?: ProjectSource | null;
  first_prompt_key?: string | null;
  reported_cost_usd?: number | null;
  api_duration_ms?: number | null;
  tool_duration_ms?: number | null;
  lines_added?: number | null;
  lines_removed?: number | null;
  compaction_count?: number | null;
  max_error_streak?: number | null;
  agent_version?: string | null;
  parse_stats?: string | null;
  child_count?: number | null;
  children_cost_usd?: number | null;
  cost_usd?: number | null;
  tool_errors?: number | null;
  raw_snippet?: string | null;
};

function parseTokensByModel(raw: string | null | undefined): Record<string, number> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        out[k] = v;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function parseStatsJson(raw: string | null | undefined): ParseStats | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ParseStats;
  } catch {
    return null;
  }
}

function rowToMeta(r: DbSessionRow): SessionMeta {
  const tokensByModel = parseTokensByModel(r.tokens_by_model);
  const meta: SessionMeta = {
    id: r.id,
    agent: r.agent,
    externalId: r.external_id,
    title: r.title,
    preview: r.preview,
    cwd: r.cwd,
    projectName: r.project_name,
    gitBranch: r.git_branch,
    model: r.model,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    messageCount: r.message_count,
    userMessageCount: r.user_message_count,
    sourcePath: r.source_path,
    fileMtime: r.file_mtime,
    fileSize: r.file_size,
    resumeCmd: r.resume_cmd,
    archived: r.archived === 1,
    ...(tokensByModel ? { tokensByModel } : {}),
    parserVersion: r.parser_version ?? 0,
    projectionRev: r.projection_rev ?? null,
    parentRef: r.parent_ref ?? null,
    projectRoot: r.project_root ?? null,
    projectSource: r.project_source ?? null,
    firstPromptKey: r.first_prompt_key ?? null,
    reportedCostUsd: r.reported_cost_usd ?? null,
    apiDurationMs: r.api_duration_ms ?? null,
    toolDurationMs: r.tool_duration_ms ?? null,
    linesAdded: r.lines_added ?? null,
    linesRemoved: r.lines_removed ?? null,
    compactionCount: r.compaction_count ?? 0,
    maxErrorStreak: r.max_error_streak ?? 0,
    agentVersion: r.agent_version ?? null,
    parseStats: parseStatsJson(r.parse_stats),
  };
  if (r.child_count !== undefined && r.child_count !== null) meta.childCount = r.child_count;
  if (r.children_cost_usd !== undefined) meta.childrenCostUsd = r.children_cost_usd;
  if (r.cost_usd !== undefined) meta.costUsd = r.cost_usd;
  if (r.tool_errors !== undefined && r.tool_errors !== null) meta.toolErrors = r.tool_errors;
  return meta;
}

const SESSION_EXTRA_COLUMNS: Array<[string, string]> = [
  ["tokens_by_model", "TEXT"],
  ["prompts_indexed", "INTEGER NOT NULL DEFAULT 0"],
  ["parser_version", "INTEGER NOT NULL DEFAULT 0"],
  ["projection_rev", "TEXT"],
  ["parent_ref", "TEXT"],
  ["project_root", "TEXT"],
  ["project_source", "TEXT"],
  ["first_prompt_key", "TEXT"],
  ["reported_cost_usd", "REAL"],
  ["api_duration_ms", "INTEGER"],
  ["tool_duration_ms", "INTEGER"],
  ["lines_added", "INTEGER"],
  ["lines_removed", "INTEGER"],
  ["compaction_count", "INTEGER NOT NULL DEFAULT 0"],
  ["max_error_streak", "INTEGER NOT NULL DEFAULT 0"],
  ["agent_version", "TEXT"],
  ["parse_stats", "TEXT"],
];

const PROMPT_EXTRA_COLUMNS: Array<[string, string]> = [
  ["kind", "TEXT NOT NULL DEFAULT 'substantive'"],
  ["tag", "TEXT"],
];

export class SessionDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private lastDataVersion = -1;

  constructor(dbPath = defaultDbPath()) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        preview TEXT NOT NULL,
        cwd TEXT,
        project_name TEXT,
        git_branch TEXT,
        model TEXT,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        user_message_count INTEGER NOT NULL,
        source_path TEXT NOT NULL UNIQUE,
        file_mtime INTEGER NOT NULL,
        file_size INTEGER NOT NULL,
        resume_cmd TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_agent_updated ON sessions(agent, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_project_updated ON sessions(project_name, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
        id UNINDEXED,
        title,
        project_name,
        cwd,
        body,
        tokenize='unicode61'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts_trigram USING fts5(
        body,
        tokenize='trigram',
        content='',
        contentless_delete=1
      );

      CREATE TABLE IF NOT EXISTS user_prompts (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        norm_text TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_user_prompts_created ON user_prompts(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_prompts_norm ON user_prompts(norm_text);

      CREATE TABLE IF NOT EXISTS usage_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER,
        day_key TEXT,
        model TEXT NOT NULL,
        model_raw TEXT,
        effort TEXT,
        input INTEGER NOT NULL DEFAULT 0,
        output INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0,
        reasoning INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL,
        duration_ms INTEGER,
        stop_reason TEXT,
        PRIMARY KEY (session_id, seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_usage_day_model ON usage_events(day_key, model);
      CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_events(ts);

      CREATE TABLE IF NOT EXISTS tool_calls (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        duration_ms INTEGER,
        PRIMARY KEY (session_id, seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_tool_target ON tool_calls(target);
      CREATE INDEX IF NOT EXISTS idx_tool_kind_status ON tool_calls(kind, status);
    `);

    this.ensureColumns("sessions", SESSION_EXTRA_COLUMNS);
    this.ensureColumns("user_prompts", PROMPT_EXTRA_COLUMNS);

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_ref);
      CREATE INDEX IF NOT EXISTS idx_sessions_project_root ON sessions(project_root, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_fpk ON sessions(first_prompt_key);
      CREATE INDEX IF NOT EXISTS idx_user_prompts_kind ON user_prompts(kind, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_prompts_tag ON user_prompts(tag);

      CREATE VIEW IF NOT EXISTS session_tree AS
      SELECT c.id AS child_id, p.id AS parent_id
      FROM sessions c
      JOIN sessions p ON p.source_path = c.parent_ref;

      CREATE VIEW IF NOT EXISTS session_metrics AS
      SELECT s.id,
        COALESCE(u.input, 0) AS input,
        COALESCE(u.output, 0) AS output,
        COALESCE(u.cache_read, 0) AS cache_read,
        COALESCE(u.cache_write, 0) AS cache_write,
        COALESCE(u.reasoning, 0) AS reasoning,
        COALESCE(u.total, 0) AS total_tokens,
        COALESCE(s.reported_cost_usd, u.cost_usd) AS cost_usd,
        COALESCE(s.api_duration_ms, u.busy_ms) AS busy_ms,
        COALESCE(t.calls, 0) AS tool_calls,
        COALESCE(t.errors, 0) AS tool_errors
      FROM sessions s
      LEFT JOIN (
        SELECT session_id,
          SUM(input) input, SUM(output) output, SUM(cache_read) cache_read,
          SUM(cache_write) cache_write, SUM(reasoning) reasoning, SUM(total) total,
          CASE WHEN COUNT(cost_usd) > 0 THEN SUM(cost_usd) ELSE NULL END AS cost_usd,
          SUM(duration_ms) busy_ms
        FROM usage_events GROUP BY session_id
      ) u ON u.session_id = s.id
      LEFT JOIN (
        SELECT session_id, COUNT(*) calls, SUM(status = 'error') errors
        FROM tool_calls GROUP BY session_id
      ) t ON t.session_id = s.id;
    `);
    this.lastDataVersion = this.getDataVersion();
  }

  private ensureColumns(table: string, defs: Array<[string, string]>): void {
    const existing = new Set(
      (
        this.db
          .prepare(`SELECT name FROM pragma_table_info('${table}')`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    for (const [col, ddl] of defs) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      }
    }
  }

  getDataVersion(): number {
    const row = this.db.prepare("PRAGMA data_version").get() as
      | { data_version: number }
      | undefined;
    return row?.data_version ?? 0;
  }

  checkExternalUpdate(): boolean {
    const cur = this.getDataVersion();
    if (cur !== this.lastDataVersion) {
      this.lastDataVersion = cur;
      return true;
    }
    return false;
  }

  close(): void {
    this.db.close();
  }

  hasAnySessions(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sessions LIMIT 1").get());
  }

  getFileStateMap(): Map<string, { id: string; fileMtime: number; fileSize: number }> {
    const rows = this.db
      .prepare(
        `SELECT id, source_path,
          CASE WHEN tokens_by_model IS NULL OR prompts_indexed = 0 OR parser_version < ? OR projection_rev IS NULL
            THEN -1 ELSE file_mtime END AS file_mtime,
          file_size
         FROM sessions`,
      )
      .all(PARSER_VERSION) as Array<{
      id: string;
      source_path: string;
      file_mtime: number;
      file_size: number;
    }>;
    const map = new Map<string, { id: string; fileMtime: number; fileSize: number }>();
    for (const r of rows) {
      map.set(r.source_path, {
        id: r.id,
        fileMtime: r.file_mtime,
        fileSize: r.file_size,
      });
    }
    return map;
  }

  private deleteSessionRows(rows: Array<{ rowid: number; id: string }>): void {
    const delFts = this.db.prepare("DELETE FROM sessions_fts WHERE id = ?");
    const delTri = this.db.prepare("DELETE FROM sessions_fts_trigram WHERE rowid = ?");
    const delPrompts = this.db.prepare("DELETE FROM user_prompts WHERE session_id = ?");
    const delUsage = this.db.prepare("DELETE FROM usage_events WHERE session_id = ?");
    const delTools = this.db.prepare("DELETE FROM tool_calls WHERE session_id = ?");
    for (const row of rows) {
      delFts.run(row.id);
      delTri.run(row.rowid);
      delPrompts.run(row.id);
      delUsage.run(row.id);
      delTools.run(row.id);
    }
  }

  upsertSession(parsed: ParsedSession): void {
    const m = parsed.meta;
    this.db.exec("BEGIN");
    try {
      const existing = this.db
        .prepare("SELECT rowid, id FROM sessions WHERE source_path = ? OR id = ?")
        .all(m.sourcePath, m.id) as Array<{ rowid: number; id: string }>;

      this.deleteSessionRows(existing);
      this.db
        .prepare("DELETE FROM sessions WHERE source_path = ? OR id = ?")
        .run(m.sourcePath, m.id);

      const ins = this.db
        .prepare(
          `INSERT INTO sessions (
            id, agent, external_id, title, preview, cwd, project_name,
            git_branch, model, started_at, updated_at, message_count,
            user_message_count, source_path, file_mtime, file_size,
            resume_cmd, archived, tokens_by_model, prompts_indexed,
            parser_version, projection_rev, parent_ref, project_root,
            project_source, first_prompt_key, reported_cost_usd,
            api_duration_ms, tool_duration_ms, lines_added, lines_removed,
            compaction_count, max_error_streak, agent_version, parse_stats
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?
          )`,
        )
        .run(
          m.id,
          m.agent,
          m.externalId,
          m.title,
          m.preview,
          m.cwd,
          m.projectName,
          m.gitBranch,
          m.model,
          m.startedAt,
          m.updatedAt,
          m.messageCount,
          m.userMessageCount,
          m.sourcePath,
          m.fileMtime,
          m.fileSize,
          m.resumeCmd,
          m.archived ? 1 : 0,
          JSON.stringify(Object.fromEntries(parsed.tokensByModel)),
          1,
          PARSER_VERSION,
          parsed.projectionRev,
          parsed.parentRef,
          parsed.projectRoot,
          parsed.projectSource,
          parsed.firstPromptKey,
          parsed.reportedCostUsd,
          parsed.apiDurationMs,
          parsed.toolDurationMs,
          parsed.linesAdded,
          parsed.linesRemoved,
          parsed.compactionCount,
          parsed.maxErrorStreak,
          parsed.agentVersion,
          JSON.stringify(parsed.parseStats),
        );
      const rowid = Number(ins.lastInsertRowid);

      const prompts = enumeratePrompts(
        parsed.messages,
        m,
        Boolean(parsed.parentRef),
      );
      const insertPrompt = this.db.prepare(
        `INSERT INTO user_prompts (session_id, seq, norm_text, raw_text, created_at, kind, tag)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const p of prompts) {
        insertPrompt.run(m.id, p.seq, p.normText, p.cleaned, p.createdAt, p.kind, p.tag);
      }

      const insertUsage = this.db.prepare(
        `INSERT INTO usage_events (
          session_id, seq, ts, day_key, model, model_raw, effort,
          input, output, cache_read, cache_write, reasoning, total,
          cost_usd, duration_ms, stop_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const u of parsed.usage) {
        insertUsage.run(
          m.id,
          u.seq,
          u.ts,
          u.dayKey,
          u.model,
          u.modelRaw,
          u.effort,
          u.input,
          u.output,
          u.cacheRead,
          u.cacheWrite,
          u.reasoning,
          u.total,
          u.costUsd,
          u.durationMs,
          u.stopReason,
        );
      }

      const insertTool = this.db.prepare(
        `INSERT INTO tool_calls (
          session_id, seq, ts, name, kind, target, status, exit_code, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const t of parsed.tools) {
        insertTool.run(
          m.id,
          t.seq,
          t.ts,
          t.name,
          t.kind,
          t.target,
          t.status,
          t.exitCode,
          t.durationMs,
        );
      }

      this.db
        .prepare(
          `INSERT INTO sessions_fts (id, title, project_name, cwd, body)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          m.id,
          m.title,
          m.projectName ?? "",
          m.cwd ?? "",
          parsed.searchText,
        );

      this.db
        .prepare("INSERT INTO sessions_fts_trigram (rowid, body) VALUES (?, ?)")
        .run(rowid, parsed.searchText);

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteBySourcePath(sourcePath: string): boolean {
    this.db.exec("BEGIN");
    try {
      const existing = this.db
        .prepare("SELECT rowid, id FROM sessions WHERE source_path = ?")
        .all(sourcePath) as Array<{ rowid: number; id: string }>;
      if (existing.length === 0) {
        this.db.exec("COMMIT");
        return false;
      }
      this.deleteSessionRows(existing);
      this.db.prepare("DELETE FROM sessions WHERE source_path = ?").run(sourcePath);
      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getById(id: string): SessionMeta | null {
    const row = this.db
      .prepare(
        `SELECT s.*, sm.cost_usd, sm.tool_errors
         FROM sessions s
         LEFT JOIN session_metrics sm ON sm.id = s.id
         WHERE s.id = ?`,
      )
      .get(id) as DbSessionRow | undefined;
    return row ? rowToMeta(row) : null;
  }

  getSessionMetrics(id: string): SessionMetrics | null {
    const row = this.db
      .prepare("SELECT * FROM session_metrics WHERE id = ?")
      .get(id) as
      | {
          input: number;
          output: number;
          cache_read: number;
          cache_write: number;
          reasoning: number;
          total_tokens: number;
          cost_usd: number | null;
          busy_ms: number | null;
          tool_calls: number;
          tool_errors: number;
        }
      | undefined;
    if (!row) return null;
    return {
      input: row.input,
      output: row.output,
      cacheRead: row.cache_read,
      cacheWrite: row.cache_write,
      reasoning: row.reasoning,
      totalTokens: row.total_tokens,
      costUsd: row.cost_usd,
      busyMs: row.busy_ms,
      toolCalls: row.tool_calls,
      toolErrors: row.tool_errors,
    };
  }

  getChildSummaries(parentId: string): Array<{
    id: string;
    title: string;
    agent: AgentKind;
    model: string | null;
    costUsd: number | null;
    toolErrors: number;
    updatedAt: number;
    messageCount: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.title, s.agent, s.model, sm.cost_usd, sm.tool_errors,
                s.updated_at, s.message_count
         FROM session_tree st
         JOIN sessions s ON s.id = st.child_id
         LEFT JOIN session_metrics sm ON sm.id = s.id
         WHERE st.parent_id = ?
         ORDER BY s.started_at ASC`,
      )
      .all(parentId) as Array<{
      id: string;
      title: string;
      agent: AgentKind;
      model: string | null;
      cost_usd: number | null;
      tool_errors: number;
      updated_at: number;
      message_count: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      agent: r.agent,
      model: r.model,
      costUsd: r.cost_usd,
      toolErrors: r.tool_errors ?? 0,
      updatedAt: r.updated_at,
      messageCount: r.message_count,
    }));
  }

  getParentSummary(childId: string): { id: string; title: string; agent: AgentKind } | null {
    const row = this.db
      .prepare(
        `SELECT p.id, p.title, p.agent
         FROM session_tree st
         JOIN sessions p ON p.id = st.parent_id
         WHERE st.child_id = ?`,
      )
      .get(childId) as { id: string; title: string; agent: AgentKind } | undefined;
    return row ?? null;
  }

  private enrichRowsWithSnippets(rows: DbSessionRow[], q: string): SessionMeta[] {
    const bodyStmt = this.db.prepare("SELECT body FROM sessions_fts WHERE id = ?");
    return rows.map((r) => {
      const meta = rowToMeta(r);
      if (q) {
        const bodyRow = bodyStmt.get(r.id) as { body: string } | undefined;
        meta.matchSnippet = buildMatchSnippet(
          bodyRow?.body || `${r.title}\n${r.preview}`,
          q,
        );
      }
      return meta;
    });
  }

  querySessions(query: SessionQuery): { items: SessionMeta[]; total: number } {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);

    const baseConds: string[] = [];
    const baseParams: Array<string | number> = [];

    if (query.onlyIds !== undefined) {
      if (query.onlyIds.length === 0) return { items: [], total: 0 };
      const ph = query.onlyIds.map(() => "?").join(",");
      baseConds.push(`s.id IN (${ph})`);
      baseParams.push(...query.onlyIds);
    }
    if (query.agent) {
      baseConds.push("s.agent = ?");
      baseParams.push(query.agent);
    }
    if (query.project) {
      if (query.project.startsWith("/")) {
        baseConds.push("(s.cwd = ? OR s.project_root = ?)");
        baseParams.push(query.project, query.project);
      } else if (query.project.startsWith("(")) {
        baseConds.push("s.project_root = ?");
        baseParams.push(query.project);
      } else {
        baseConds.push("(s.project_name = ? OR s.project_root = ?)");
        baseParams.push(query.project, query.project);
      }
    }
    if (typeof query.from === "number" && Number.isFinite(query.from)) {
      baseConds.push("s.updated_at >= ?");
      baseParams.push(query.from);
    }
    if (typeof query.to === "number" && Number.isFinite(query.to)) {
      baseConds.push("s.updated_at <= ?");
      baseParams.push(query.to);
    }
    if (query.includeArchived === false) {
      baseConds.push("s.archived = 0");
    }
    if (!query.includeChildren) {
      baseConds.push(
        "NOT EXISTS (SELECT 1 FROM session_tree st WHERE st.child_id = s.id)",
      );
    }

    const selectEnriched = `
      s.*,
      sm.cost_usd AS cost_usd,
      sm.tool_errors AS tool_errors,
      ch.child_count AS child_count,
      ch.children_cost_usd AS children_cost_usd
    `;
    const joinEnriched = `
      LEFT JOIN session_metrics sm ON sm.id = s.id
      LEFT JOIN (
        SELECT st.parent_id, COUNT(*) AS child_count,
               CASE WHEN COUNT(cm.cost_usd) > 0 THEN SUM(cm.cost_usd) ELSE NULL END AS children_cost_usd
        FROM session_tree st
        LEFT JOIN session_metrics cm ON cm.id = st.child_id
        GROUP BY st.parent_id
      ) ch ON ch.parent_id = s.id
    `;

    const orderBy =
      query.sort === "cost"
        ? "COALESCE(sm.cost_usd, -1) DESC, s.updated_at DESC"
        : "s.updated_at DESC";

    const q = query.q?.trim() ?? "";
    if (!q) {
      const where = baseConds.length ? `WHERE ${baseConds.join(" AND ")}` : "";
      const countRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM sessions s ${where}`)
        .get(...baseParams) as { cnt: number };
      const rows = this.db
        .prepare(
          `SELECT ${selectEnriched}
           FROM sessions s
           ${joinEnriched}
           ${where}
           ORDER BY ${orderBy}
           LIMIT ? OFFSET ?`,
        )
        .all(...baseParams, limit, offset) as DbSessionRow[];
      return { items: rows.map(rowToMeta), total: countRow.cnt };
    }

    // 1. Non-CJK query -> FTS5 unicode61 with bm25 relevance and safe sentinel snippet.
    if (!hasCjk(q)) {
      const ftsMatch = buildFtsQuery(q);
      if (ftsMatch) {
        const conds = [...baseConds, "sessions_fts MATCH ?"];
        const params = [...baseParams, ftsMatch];
        const where = `WHERE ${conds.join(" AND ")}`;
        const ftsOrder =
          query.sort === "relevance"
            ? "bm25(sessions_fts), s.updated_at DESC"
            : orderBy;
        try {
          const countRow = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM sessions s
               JOIN sessions_fts ON sessions_fts.id = s.id
               ${where}`,
            )
            .get(...params) as { cnt: number };
          if (countRow.cnt > 0) {
            const rows = this.db
              .prepare(
                `SELECT ${selectEnriched},
                        snippet(sessions_fts, 4, '__H_OPEN__', '__H_CLOSE__', '…', 20) AS raw_snippet
                 FROM sessions s
                 JOIN sessions_fts ON sessions_fts.id = s.id
                 ${joinEnriched}
                 ${where}
                 ORDER BY ${ftsOrder}
                 LIMIT ? OFFSET ?`,
              )
              .all(...params, limit, offset) as DbSessionRow[];
            const items = rows.map((r) => {
              const meta = rowToMeta(r);
              if (r.raw_snippet) {
                meta.matchSnippet = r.raw_snippet
                  .replaceAll("[[H]]", "")
                  .replaceAll("[[/H]]", "")
                  .replaceAll("__H_OPEN__", "[[H]]")
                  .replaceAll("__H_CLOSE__", "[[/H]]");
              }
              return meta;
            });
            return { items, total: countRow.cnt };
          }
        } catch {
          // Fall through to LIKE query if FTS5 rejects syntax.
        }
      }
    }

    // 2. CJK query >= 3 chars -> trigram index (searchText already includes title, cwd, and body).
    if (hasCjk(q) && q.length >= 3) {
      const triMatch = buildTrigramQuery(q);
      if (triMatch) {
        try {
          const conds = [
            ...baseConds,
            "s.rowid IN (SELECT rowid FROM sessions_fts_trigram WHERE sessions_fts_trigram MATCH ?)",
          ];
          const params = [...baseParams, triMatch];
          const where = `WHERE ${conds.join(" AND ")}`;
          const rows = this.db
            .prepare(
              `SELECT ${selectEnriched}, COUNT(*) OVER() AS _total
               FROM sessions s
               ${joinEnriched}
               ${where}
               ORDER BY ${orderBy}
               LIMIT ? OFFSET ?`,
            )
            .all(...params, limit, offset) as Array<DbSessionRow & { _total: number }>;
          let total = rows.length > 0 ? rows[0]._total : 0;
          if (rows.length === 0 && offset > 0) {
            const countRow = this.db
              .prepare(`SELECT COUNT(*) AS cnt FROM sessions s ${where}`)
              .get(...params) as { cnt: number };
            total = countRow.cnt;
          }
          if (total > 0) {
            return {
              items: this.enrichRowsWithSnippets(rows, q),
              total,
            };
          }
        } catch {
          // Fall through to LIKE scan if trigram rejects syntax.
        }
      }
    }

    // 3. Substring fallback (1-2 CJK chars or partial tokens).
    const pattern = `%${escapeLike(q)}%`;
    const conds = [
      ...baseConds,
      "(s.title LIKE ? ESCAPE '\\' OR s.preview LIKE ? ESCAPE '\\' OR COALESCE(s.cwd, '') LIKE ? ESCAPE '\\' OR s.id IN (SELECT id FROM sessions_fts WHERE body LIKE ? ESCAPE '\\'))",
    ];
    const params = [...baseParams, pattern, pattern, pattern, pattern];
    const where = `WHERE ${conds.join(" AND ")}`;

    const rows = this.db
      .prepare(
        `SELECT ${selectEnriched}, COUNT(*) OVER() AS _total
         FROM sessions s
         ${joinEnriched}
         ${where}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<DbSessionRow & { _total: number }>;

    let total = rows.length > 0 ? rows[0]._total : 0;
    if (rows.length === 0 && offset > 0) {
      const countRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM sessions s ${where}`)
        .get(...params) as { cnt: number };
      total = countRow.cnt;
    }

    return { items: this.enrichRowsWithSnippets(rows, q), total };
  }

  getStats(): SessionStats {
    const byAgent: Record<AgentKind, number> = {
      claude: 0,
      codex: 0,
      pi: 0,
      agy: 0,
    };

    const agentRows = this.db
      .prepare("SELECT agent, COUNT(*) AS cnt FROM sessions GROUP BY agent")
      .all() as Array<{ agent: AgentKind; cnt: number }>;

    let total = 0;
    for (const r of agentRows) {
      if (r.agent in byAgent) {
        byAgent[r.agent] = r.cnt;
      }
      total += r.cnt;
    }

    const projectRows = this.db
      .prepare(
        `SELECT s.project_name AS name, s.cwd, s.project_root, COUNT(*) AS cnt,
                CASE WHEN COUNT(sm.cost_usd) > 0 THEN SUM(sm.cost_usd) ELSE NULL END AS cost_usd,
                COALESCE(SUM(sm.output), 0) AS output_tokens
         FROM sessions s
         LEFT JOIN session_metrics sm ON sm.id = s.id
         WHERE s.project_name IS NOT NULL AND s.project_name != ''
         GROUP BY s.project_name, s.cwd
         ORDER BY cnt DESC, s.project_name, s.cwd`,
      )
      .all() as Array<{
      name: string;
      cwd: string | null;
      project_root: string | null;
      cnt: number;
      cost_usd: number | null;
      output_tokens: number;
    }>;

    const lastRow = this.db
      .prepare("SELECT MAX(updated_at) AS last_updated FROM sessions")
      .get() as { last_updated: number | null };

    return {
      total,
      byAgent,
      tokenUsage: this.db
        .prepare(
          `SELECT s.cwd, u.key AS model, SUM(u.value) AS tokens
           FROM sessions s, json_each(s.tokens_by_model) u
           GROUP BY s.cwd, u.key ORDER BY s.cwd, tokens DESC, model`,
        )
        .all() as SessionStats["tokenUsage"],
      projects: projectRows.map((p) => ({
        name: p.name,
        cwd: p.cwd,
        projectRoot: p.project_root,
        count: p.cnt,
        costUsd: p.cost_usd,
        outputTokens: p.output_tokens,
      })),
      lastUpdatedAt: lastRow?.last_updated ?? null,
    };
  }

  queryPrompts(query: PromptQuery = {}): {
    top: TopPrompt[];
    items: PromptEntry[];
    total: number;
    kinds: Record<string, number>;
  } {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);
    const topLimit = Math.min(Math.max(query.topLimit ?? 20, 1), 50);

    const baseConds: string[] = [];
    const baseParams: Array<string | number> = [];

    if (query.agent) {
      baseConds.push("s.agent = ?");
      baseParams.push(query.agent);
    }
    if (query.cwd) {
      baseConds.push("s.cwd = ?");
      baseParams.push(query.cwd);
    } else if (query.project) {
      if (query.project.startsWith("/")) {
        baseConds.push("(s.project_root = ? OR s.cwd = ?)");
        baseParams.push(query.project, query.project);
      } else if (query.project.startsWith("(")) {
        baseConds.push("s.project_root = ?");
        baseParams.push(query.project);
      } else {
        baseConds.push("(s.project_name = ? OR s.project_root = ?)");
        baseParams.push(query.project, query.project);
      }
    }
    if (query.unmapped) {
      baseConds.push("(s.project_root IS NULL OR s.project_root = '(general)')");
    }
    if (typeof query.from === "number" && Number.isFinite(query.from)) {
      baseConds.push("p.created_at >= ?");
      baseParams.push(query.from);
    }
    if (typeof query.to === "number" && Number.isFinite(query.to)) {
      baseConds.push("p.created_at <= ?");
      baseParams.push(query.to);
    }
    const q = query.q?.trim() ?? "";
    if (q) {
      const normQ = q.replace(/\s+/g, " ").trim().toLowerCase();
      baseConds.push("(p.raw_text LIKE ? ESCAPE '\\' OR p.norm_text LIKE ? ESCAPE '\\')");
      baseParams.push(`%${escapeLike(q)}%`, `%${escapeLike(normQ)}%`);
    }

    const baseWhere = baseConds.length ? `WHERE ${baseConds.join(" AND ")}` : "";
    const kindRows = this.db
      .prepare(
        `SELECT p.kind, COUNT(*) AS cnt
         FROM user_prompts p
         JOIN sessions s ON s.id = p.session_id
         ${baseWhere}
         GROUP BY p.kind`,
      )
      .all(...baseParams) as Array<{ kind: string; cnt: number }>;
    const kinds: Record<string, number> = {};
    for (const kr of kindRows) kinds[kr.kind] = kr.cnt;

    const kindFilter = query.kind ?? "substantive";
    const conds = [...baseConds];
    const params = [...baseParams];
    if (kindFilter !== "all") {
      conds.push("p.kind = ?");
      params.push(kindFilter);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";

    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM user_prompts p
         JOIN sessions s ON s.id = p.session_id
         ${where}`,
      )
      .get(...params) as { cnt: number };

    const minSessions =
      typeof query.minSessions === "number" && query.minSessions > 1
        ? Math.floor(query.minSessions)
        : 0;
    const having = minSessions > 1 ? `HAVING COUNT(DISTINCT p.session_id) >= ${minSessions}` : "";

    const topRows = this.db
      .prepare(
        `SELECT p.norm_text, p.raw_text, p.kind, p.tag,
                p.session_id AS latest_session_id,
                p.seq AS latest_seq,
                COALESCE(s.projection_rev, '') AS latest_rev,
                COUNT(*) AS cnt, COUNT(DISTINCT p.session_id) AS session_cnt,
                MAX(p.created_at) AS last_used_at
         FROM user_prompts p
         JOIN sessions s ON s.id = p.session_id
         ${where}
         GROUP BY p.norm_text
         ${having}
         ORDER BY cnt DESC, last_used_at DESC
         LIMIT ?`,
      )
      .all(...params, topLimit) as Array<{
      norm_text: string;
      raw_text: string;
      kind: PromptKind;
      tag: string | null;
      latest_session_id: string;
      latest_seq: number;
      latest_rev: string;
      cnt: number;
      session_cnt: number;
      last_used_at: number;
    }>;

    const itemRows = this.db
      .prepare(
        `SELECT p.session_id, p.seq, COALESCE(s.projection_rev, '') AS rev,
                s.agent, s.project_name, s.cwd, s.project_root, s.title,
                p.raw_text, p.kind, p.tag, p.created_at
         FROM user_prompts p
         JOIN sessions s ON s.id = p.session_id
         ${where}
         ORDER BY p.created_at DESC, p.seq DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<{
      session_id: string;
      seq: number;
      rev: string;
      agent: AgentKind;
      project_name: string | null;
      cwd: string | null;
      project_root: string | null;
      title: string;
      raw_text: string;
      kind: PromptKind;
      tag: string | null;
      created_at: number;
    }>;

    return {
      top: topRows.map((r) => ({
        text: r.raw_text,
        normText: r.norm_text,
        kind: r.kind,
        tag: r.tag,
        count: r.cnt,
        sessionCount: r.session_cnt,
        lastUsedAt: r.last_used_at,
        latestSessionId: r.latest_session_id,
        latestSeq: r.latest_seq,
        latestRev: r.latest_rev,
      })),
      items: itemRows.map((r) => ({
        sessionId: r.session_id,
        seq: r.seq,
        rev: r.rev,
        agent: r.agent,
        projectName: r.project_name,
        cwd: r.cwd,
        projectRoot: r.project_root,
        sessionTitle: r.title,
        text: r.raw_text,
        kind: r.kind,
        tag: r.tag,
        createdAt: r.created_at,
      })),
      total: countRow.cnt,
      kinds,
    };
  }
}
