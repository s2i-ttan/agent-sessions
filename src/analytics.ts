import fs from "node:fs";
import { allAdapters } from "./adapters/index.ts";
import { escapeLike, PARSER_VERSION, SessionDb } from "./db.ts";
import type { SessionIndexer } from "./indexer.ts";
import { computeDayKey, redactSecrets } from "./taxonomy.ts";
import type { AgentKind, ParseStats } from "./types.ts";
import type { UserDb } from "./user-db.ts";

export type AnalyticsFilter = {
  from?: number;
  to?: number;
  agent?: AgentKind;
  project?: string;
  includeArchived?: boolean;
  includeChildren?: boolean;
};

function buildSessionFilter(
  filter: AnalyticsFilter,
  alias = "s",
  defaultTopLevel = false,
): { where: string; params: Array<string | number>; conds: string[] } {
  const conds: string[] = [];
  const params: Array<string | number> = [];

  if (filter.agent) {
    conds.push(`${alias}.agent = ?`);
    params.push(filter.agent);
  }
  if (filter.project) {
    if (filter.project.startsWith("/")) {
      conds.push(`(${alias}.project_root = ? OR ${alias}.cwd = ?)`);
      params.push(filter.project, filter.project);
    } else if (filter.project.startsWith("(")) {
      conds.push(`${alias}.project_root = ?`);
      params.push(filter.project);
    } else {
      conds.push(`(${alias}.project_name = ? OR ${alias}.project_root = ?)`);
      params.push(filter.project, filter.project);
    }
  }
  if (typeof filter.from === "number" && Number.isFinite(filter.from)) {
    conds.push(`${alias}.updated_at >= ?`);
    params.push(filter.from);
  }
  if (typeof filter.to === "number" && Number.isFinite(filter.to)) {
    conds.push(`${alias}.updated_at <= ?`);
    params.push(filter.to);
  }
  if (filter.includeArchived === false) {
    conds.push(`${alias}.archived = 0`);
  }
  const wantChildren = filter.includeChildren ?? !defaultTopLevel;
  if (!wantChildren) {
    conds.push(
      `NOT EXISTS (SELECT 1 FROM session_tree st WHERE st.child_id = ${alias}.id)`,
    );
  }
  return {
    conds,
    params,
    where: conds.length ? `WHERE ${conds.join(" AND ")}` : "",
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function getRoutes(db: SessionDb, filter: AnalyticsFilter) {
  const f = buildSessionFilter(filter, "s", true);
  const totalRow = db.db
    .prepare(`SELECT COUNT(*) AS cnt FROM sessions s ${f.where}`)
    .get(...f.params) as { cnt: number };

  const unmappedConds = [...f.conds, "(s.project_root IS NULL OR s.project_root = '(general)')"];
  const unmappedRow = db.db
    .prepare(`SELECT COUNT(*) AS cnt FROM sessions s WHERE ${unmappedConds.join(" AND ")}`)
    .get(...f.params) as { cnt: number };

  const rows = db.db
    .prepare(
      `WITH filtered AS (
         SELECT s.id, s.agent, s.title, s.updated_at,
                COALESCE(s.project_root, s.cwd) AS group_root,
                s.cwd, s.project_name, s.project_source,
                sm.cost_usd,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(s.project_root, s.cwd), s.agent
                  ORDER BY s.updated_at DESC
                ) AS rn,
                COUNT(*) OVER (
                  PARTITION BY COALESCE(s.project_root, s.cwd), s.agent
                ) AS cnt,
                CASE WHEN COUNT(sm.cost_usd) OVER (
                  PARTITION BY COALESCE(s.project_root, s.cwd), s.agent
                ) > 0 THEN SUM(sm.cost_usd) OVER (
                  PARTITION BY COALESCE(s.project_root, s.cwd), s.agent
                ) ELSE NULL END AS total_cost
         FROM sessions s
         LEFT JOIN session_metrics sm ON sm.id = s.id
         ${f.where ? f.where + " AND" : "WHERE"} COALESCE(s.project_root, s.cwd) IS NOT NULL
           AND COALESCE(s.project_root, s.cwd) != ''
       )
       SELECT group_root AS project_root, cwd, project_name, project_source,
              agent, cnt, total_cost, id AS latest_id, title AS latest_title,
              updated_at AS latest_updated_at
       FROM filtered
       WHERE rn = 1
       ORDER BY latest_updated_at DESC`,
    )
    .all(...f.params) as Array<{
    project_root: string;
    cwd: string | null;
    project_name: string | null;
    project_source: string | null;
    agent: AgentKind;
    cnt: number;
    total_cost: number | null;
    latest_id: string;
    latest_title: string;
    latest_updated_at: number;
  }>;

  return {
    indexedTotal: totalRow.cnt,
    unmappedCount: unmappedRow.cnt,
    lines: rows.map((r) => ({
      projectRoot: r.project_root,
      cwd: r.cwd,
      projectName: r.project_name || r.project_root.split("/").filter(Boolean).pop() || r.project_root,
      projectSource: r.project_source,
      agent: r.agent,
      count: r.cnt,
      costUsd: r.total_cost,
      latest: {
        id: r.latest_id,
        title: r.latest_title,
        updatedAt: r.latest_updated_at,
      },
    })),
  };
}

export function getOverview(db: SessionDb, filter: AnalyticsFilter) {
  const f = buildSessionFilter({ ...filter, includeChildren: true }, "s", false);

  const sessRow = db.db
    .prepare(
      `SELECT
         SUM(CASE WHEN NOT EXISTS (SELECT 1 FROM session_tree st WHERE st.child_id = s.id) THEN 1 ELSE 0 END) AS top_level,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM session_tree st WHERE st.child_id = s.id) THEN 1 ELSE 0 END) AS children,
         COUNT(sm.cost_usd) AS cost_sessions,
         CASE WHEN COUNT(sm.cost_usd) > 0 THEN SUM(sm.cost_usd) ELSE NULL END AS total_cost,
         COUNT(*) AS all_sessions,
         COALESCE(SUM(sm.input), 0) AS input,
         COALESCE(SUM(sm.output), 0) AS output,
         COALESCE(SUM(sm.cache_read), 0) AS cache_read,
         COALESCE(SUM(sm.cache_write), 0) AS cache_write,
         COALESCE(SUM(sm.reasoning), 0) AS reasoning,
         COALESCE(SUM(sm.total_tokens), 0) AS total_tokens,
         COALESCE(SUM(sm.tool_calls), 0) AS tool_calls,
         COALESCE(SUM(sm.tool_errors), 0) AS tool_errors,
         COALESCE(SUM(s.lines_added), 0) AS lines_added,
         COALESCE(SUM(s.lines_removed), 0) AS lines_removed,
         AVG(s.api_duration_ms) AS avg_api_duration_ms
       FROM sessions s
       LEFT JOIN session_metrics sm ON sm.id = s.id
       ${f.where}`,
    )
    .get(...f.params) as {
    top_level: number | null;
    children: number | null;
    cost_sessions: number;
    total_cost: number | null;
    all_sessions: number;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    reasoning: number;
    total_tokens: number;
    tool_calls: number;
    tool_errors: number;
    lines_added: number;
    lines_removed: number;
    avg_api_duration_ms: number | null;
  };

  const pConds = [...f.conds, "p.kind = 'substantive'"];
  const promptRow = db.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM user_prompts p
       JOIN sessions s ON s.id = p.session_id
       WHERE ${pConds.join(" AND ")}`,
    )
    .get(...f.params) as { cnt: number };

  const topCostRows = db.db
    .prepare(
      `SELECT s.id, s.title, s.agent, s.project_name, s.cwd, s.model,
              s.updated_at, sm.cost_usd, sm.output, sm.total_tokens, sm.tool_errors
       FROM sessions s
       LEFT JOIN session_metrics sm ON sm.id = s.id
       ${f.where ? f.where + " AND" : "WHERE"} sm.cost_usd IS NOT NULL
       ORDER BY sm.cost_usd DESC
       LIMIT 10`,
    )
    .all(...f.params) as Array<{
    id: string;
    title: string;
    agent: AgentKind;
    project_name: string | null;
    cwd: string | null;
    model: string | null;
    updated_at: number;
    cost_usd: number;
    output: number;
    total_tokens: number;
    tool_errors: number;
  }>;

  const cacheDenom = sessRow.input + sessRow.cache_read + sessRow.cache_write;
  const costCoveragePct =
    sessRow.all_sessions > 0
      ? round1((100 * sessRow.cost_sessions) / sessRow.all_sessions)
      : 0;
  const cacheHitRatePct =
    cacheDenom > 0 ? round1((100 * sessRow.cache_read) / cacheDenom) : 0;
  const toolErrorRatePct =
    sessRow.tool_calls > 0
      ? round1((100 * sessRow.tool_errors) / sessRow.tool_calls)
      : 0;

  return {
    topLevelSessions: sessRow.top_level ?? 0,
    childSessions: sessRow.children ?? 0,
    substantivePrompts: promptRow.cnt,
    reportedCostUsd: sessRow.total_cost,
    costCoveragePct,
    tokens: {
      input: sessRow.input,
      output: sessRow.output,
      cacheRead: sessRow.cache_read,
      cacheWrite: sessRow.cache_write,
      reasoning: sessRow.reasoning,
      total: sessRow.total_tokens,
    },
    cacheHitRatePct,
    toolCalls: sessRow.tool_calls,
    toolErrors: sessRow.tool_errors,
    toolErrorRatePct,
    linesAdded: sessRow.lines_added,
    linesRemoved: sessRow.lines_removed,
    avgApiDurationMs:
      sessRow.avg_api_duration_ms !== null ? Math.round(sessRow.avg_api_duration_ms) : null,
    topCostSessions: topCostRows.map((r) => ({
      id: r.id,
      title: r.title,
      agent: r.agent,
      projectName: r.project_name,
      cwd: r.cwd,
      model: r.model,
      updatedAt: r.updated_at,
      costUsd: r.cost_usd,
      outputTokens: r.output,
      totalTokens: r.total_tokens,
      toolErrors: r.tool_errors,
    })),
  };
}

export function getDaily(db: SessionDb, filter: AnalyticsFilter) {
  // Filter by event day_key rather than session updated_at so multi-day sessions stay accurate.
  const f = buildSessionFilter(
    { ...filter, from: undefined, to: undefined, includeChildren: true },
    "s",
    false,
  );
  const conds = [...f.conds, "u.day_key IS NOT NULL"];
  const params = [...f.params];
  if (typeof filter.from === "number" && Number.isFinite(filter.from)) {
    const dk = computeDayKey(filter.from);
    if (dk) {
      conds.push("u.day_key >= ?");
      params.push(dk);
    }
  }
  if (typeof filter.to === "number" && Number.isFinite(filter.to)) {
    const dk = computeDayKey(filter.to);
    if (dk) {
      conds.push("u.day_key <= ?");
      params.push(dk);
    }
  }

  const rows = db.db
    .prepare(
      `SELECT u.day_key AS day, s.agent,
              CASE WHEN COUNT(u.cost_usd) > 0 THEN SUM(u.cost_usd) ELSE NULL END AS cost_usd,
              COUNT(u.cost_usd) AS cost_events,
              COUNT(*) AS total_events,
              SUM(u.input) AS input,
              SUM(u.output) AS output,
              SUM(u.cache_read) AS cache_read,
              SUM(u.total) AS total,
              COUNT(DISTINCT u.session_id) AS sessions
       FROM usage_events u
       JOIN sessions s ON s.id = u.session_id
       WHERE ${conds.join(" AND ")}
       GROUP BY u.day_key, s.agent
       ORDER BY u.day_key ASC`,
    )
    .all(...params) as Array<{
    day: string;
    agent: AgentKind;
    cost_usd: number | null;
    cost_events: number;
    total_events: number;
    input: number;
    output: number;
    cache_read: number;
    total: number;
    sessions: number;
  }>;

  const byDay = new Map<
    string,
    {
      day: string;
      costUsd: number | null;
      costEvents: number;
      totalEvents: number;
      input: number;
      output: number;
      cacheRead: number;
      total: number;
      sessions: number;
      byAgent: Partial<Record<AgentKind, { costUsd: number | null; output: number; total: number; sessions: number }>>;
    }
  >();

  for (const r of rows) {
    let entry = byDay.get(r.day);
    if (!entry) {
      entry = {
        day: r.day,
        costUsd: null,
        costEvents: 0,
        totalEvents: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        total: 0,
        sessions: 0,
        byAgent: {},
      };
      byDay.set(r.day, entry);
    }
    if (r.cost_usd !== null) {
      entry.costUsd = (entry.costUsd ?? 0) + r.cost_usd;
    }
    entry.costEvents += r.cost_events;
    entry.totalEvents += r.total_events;
    entry.input += r.input;
    entry.output += r.output;
    entry.cacheRead += r.cache_read;
    entry.total += r.total;
    entry.sessions += r.sessions;
    entry.byAgent[r.agent] = {
      costUsd: r.cost_usd,
      output: r.output,
      total: r.total,
      sessions: r.sessions,
    };
  }

  return {
    series: [...byDay.values()].map((d) => ({
      day: d.day,
      costUsd: d.costUsd,
      costCoveragePct: d.totalEvents > 0 ? round1((100 * d.costEvents) / d.totalEvents) : 0,
      input: d.input,
      output: d.output,
      cacheRead: d.cacheRead,
      total: d.total,
      sessions: d.sessions,
      byAgent: d.byAgent,
    })),
  };
}

export function getHeatmap(db: SessionDb, filter: AnalyticsFilter) {
  const fromTs = filter.from ?? Date.now() - 180 * 86_400_000;
  const f = buildSessionFilter(
    { ...filter, from: undefined, to: undefined, includeChildren: true },
    "s",
    false,
  );
  const conds = [...f.conds, "p.created_at >= ?"];
  const params: Array<string | number> = [...f.params, fromTs];
  if (typeof filter.to === "number" && Number.isFinite(filter.to)) {
    conds.push("p.created_at <= ?");
    params.push(filter.to);
  }
  const rows = db.db
    .prepare(
      `SELECT p.session_id, p.created_at
       FROM user_prompts p
       JOIN sessions s ON s.id = p.session_id
       WHERE ${conds.join(" AND ")}`,
    )
    .all(...params) as Array<{
    session_id: string;
    created_at: number;
  }>;

  const dailyMap = new Map<string, { prompts: number; sessions: Set<string> }>();
  const weekHour: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0));

  for (const r of rows) {
    const dk = computeDayKey(r.created_at);
    if (!dk) continue;
    let bucket = dailyMap.get(dk);
    if (!bucket) {
      bucket = { prompts: 0, sessions: new Set() };
      dailyMap.set(dk, bucket);
    }
    bucket.prompts++;
    bucket.sessions.add(r.session_id);
    const dt = new Date(r.created_at);
    weekHour[dt.getDay()][dt.getHours()]++;
  }

  return {
    daily: [...dailyMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, v]) => ({ day, prompts: v.prompts, sessions: v.sessions.size })),
    weekHour,
  };
}

export function getModels(db: SessionDb, filter: AnalyticsFilter) {
  const f = buildSessionFilter({ ...filter, includeChildren: true }, "s", false);
  const rows = db.db
    .prepare(
      `SELECT u.model,
              COUNT(DISTINCT u.session_id) AS sessions,
              COUNT(*) AS calls,
              SUM(u.input) AS input,
              SUM(u.output) AS output,
              SUM(u.cache_read) AS cache_read,
              SUM(u.cache_write) AS cache_write,
              SUM(u.total) AS total,
              CASE WHEN COUNT(u.cost_usd) > 0 THEN SUM(u.cost_usd) ELSE NULL END AS cost_usd
       FROM usage_events u
       JOIN sessions s ON s.id = u.session_id
       ${f.where}
       GROUP BY u.model
       ORDER BY total DESC`,
    )
    .all(...f.params) as Array<{
    model: string;
    sessions: number;
    calls: number;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    total: number;
    cost_usd: number | null;
  }>;

  const toolErrByModel = new Map<string, { calls: number; errors: number }>();
  const toolRows = db.db
    .prepare(
      `SELECT s.id, sm.tool_calls, sm.tool_errors,
              (SELECT u.model FROM usage_events u WHERE u.session_id = s.id GROUP BY u.model ORDER BY SUM(u.total) DESC LIMIT 1) AS primary_model
       FROM sessions s
       LEFT JOIN session_metrics sm ON sm.id = s.id
       ${f.where}`,
    )
    .all(...f.params) as Array<{
    id: string;
    tool_calls: number;
    tool_errors: number;
    primary_model: string | null;
  }>;
  for (const r of toolRows) {
    if (!r.primary_model) continue;
    const prev = toolErrByModel.get(r.primary_model) ?? { calls: 0, errors: 0 };
    prev.calls += r.tool_calls ?? 0;
    prev.errors += r.tool_errors ?? 0;
    toolErrByModel.set(r.primary_model, prev);
  }

  return {
    models: rows.map((r) => {
      const denom = r.input + r.cache_read + r.cache_write;
      const t = toolErrByModel.get(r.model);
      return {
        model: r.model,
        sessions: r.sessions,
        calls: r.calls,
        output: r.output,
        cacheRead: r.cache_read,
        total: r.total,
        cacheHitRatePct: denom > 0 ? round1((100 * r.cache_read) / denom) : 0,
        costUsd: r.cost_usd,
        toolErrorRatePct: t && t.calls > 0 ? round1((100 * t.errors) / t.calls) : 0,
      };
    }),
  };
}

export function getTools(db: SessionDb, filter: AnalyticsFilter) {
  const f = buildSessionFilter({ ...filter, includeChildren: true }, "s", false);

  const byKind = db.db
    .prepare(
      `SELECT t.kind, COUNT(*) AS calls, SUM(t.status = 'error') AS errors
       FROM tool_calls t
       JOIN sessions s ON s.id = t.session_id
       ${f.where}
       GROUP BY t.kind
       ORDER BY calls DESC`,
    )
    .all(...f.params) as Array<{ kind: string; calls: number; errors: number }>;

  const byName = db.db
    .prepare(
      `SELECT t.name, t.kind, COUNT(*) AS calls, SUM(t.status = 'error') AS errors
       FROM tool_calls t
       JOIN sessions s ON s.id = t.session_id
       ${f.where}
       GROUP BY t.name, t.kind
       ORDER BY calls DESC
       LIMIT 30`,
    )
    .all(...f.params) as Array<{ name: string; kind: string; calls: number; errors: number }>;

  const topFailingTargets = db.db
    .prepare(
      `SELECT t.kind, t.name, t.target, COUNT(*) AS calls, SUM(t.status = 'error') AS errors
       FROM tool_calls t
       JOIN sessions s ON s.id = t.session_id
       ${f.where ? f.where + " AND" : "WHERE"} t.target IS NOT NULL AND t.target != ''
       GROUP BY t.kind, t.name, t.target
       HAVING errors > 0
       ORDER BY errors DESC, calls DESC
       LIMIT 25`,
    )
    .all(...f.params) as Array<{
    kind: string;
    name: string;
    target: string;
    calls: number;
    errors: number;
  }>;

  const mapRate = <T extends { calls: number; errors: number }>(row: T) => ({
    ...row,
    errorRatePct: row.calls > 0 ? round1((100 * row.errors) / row.calls) : 0,
  });

  return {
    byKind: byKind.map(mapRate),
    byName: byName.map(mapRate),
    topFailingTargets: topFailingTargets.map(mapRate),
  };
}

const CORRECTION_RE =
  /\b(?:wrong|incorrect|actually|no,|don't|instead)\b|不对|不是|错了|重来|撤回/i;

export function getFriction(db: SessionDb, filter: AnalyticsFilter) {
  const f = buildSessionFilter(filter, "s", true);
  const rows = db.db
    .prepare(
      `SELECT s.id, s.title, s.agent, s.project_name, s.cwd, s.updated_at,
              s.compaction_count, s.max_error_streak,
              COALESCE(sm.tool_errors, 0) AS tool_errors,
              (SELECT COUNT(*) FROM user_prompts p WHERE p.session_id = s.id AND p.kind = 'interrupt') AS prompt_interrupts,
              (SELECT COUNT(*) FROM tool_calls t WHERE t.session_id = s.id AND t.status = 'interrupted') AS tool_interrupts,
              (SELECT COUNT(*) FROM usage_events u WHERE u.session_id = s.id AND u.stop_reason IN ('max_tokens', 'error', 'length', 'ERROR')) AS abnormal_stops
       FROM sessions s
       LEFT JOIN session_metrics sm ON sm.id = s.id
       ${f.where}`,
    )
    .all(...f.params) as Array<{
    id: string;
    title: string;
    agent: AgentKind;
    project_name: string | null;
    cwd: string | null;
    updated_at: number;
    compaction_count: number;
    max_error_streak: number;
    tool_errors: number;
    prompt_interrupts: number;
    tool_interrupts: number;
    abnormal_stops: number;
  }>;

  const correctionStmt = db.db.prepare(
    "SELECT raw_text FROM user_prompts WHERE session_id = ? AND kind = 'substantive'",
  );

  const items = [];
  for (const r of rows) {
    const prompts = correctionStmt.all(r.id) as Array<{ raw_text: string }>;
    let correctionPrompts = 0;
    for (const p of prompts) {
      if (CORRECTION_RE.test(p.raw_text)) correctionPrompts++;
    }
    const interrupts = (r.prompt_interrupts ?? 0) + (r.tool_interrupts ?? 0);
    const abnormalStops = r.abnormal_stops ?? 0;
    const toolErrors = r.tool_errors ?? 0;
    const repeatLoops = r.max_error_streak >= 3 ? r.max_error_streak - 2 : 0;
    const compactions = r.compaction_count ?? 0;
    const score =
      2 * interrupts +
      2 * abnormalStops +
      toolErrors +
      correctionPrompts +
      3 * repeatLoops +
      compactions;
    if (score <= 0) continue;
    items.push({
      sessionId: r.id,
      title: r.title,
      agent: r.agent,
      projectName: r.project_name,
      cwd: r.cwd,
      updatedAt: r.updated_at,
      score,
      signals: {
        interrupts,
        abnormalStops,
        toolErrors,
        correctionPrompts,
        repeatLoops,
        compactions,
      },
    });
  }

  items.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return { heuristic: true, items: items.slice(0, 30) };
}

function queryArenaSessions(db: SessionDb, key: string, userDb?: UserDb | null) {
  const rows = db.db
    .prepare(
      `SELECT s.id, s.title, s.agent, s.model, s.started_at, s.updated_at,
              s.user_message_count, s.api_duration_ms,
              COALESCE(sm.output, 0) AS output,
              sm.cost_usd, sm.busy_ms,
              COALESCE(sm.tool_errors, 0) AS tool_errors,
              (SELECT u.model FROM usage_events u WHERE u.session_id = s.id GROUP BY u.model ORDER BY SUM(u.total) DESC LIMIT 1) AS norm_model,
              (SELECT u.effort FROM usage_events u WHERE u.session_id = s.id GROUP BY u.effort ORDER BY COUNT(*) DESC LIMIT 1) AS effort,
              (SELECT COUNT(DISTINCT t.target) FROM tool_calls t WHERE t.session_id = s.id AND t.kind IN ('edit', 'write') AND t.target IS NOT NULL) AS files_edited,
              (SELECT p.raw_text FROM user_prompts p WHERE p.session_id = s.id ORDER BY p.seq ASC LIMIT 1) AS first_prompt
       FROM sessions s
       LEFT JOIN session_metrics sm ON sm.id = s.id
       WHERE s.first_prompt_key = ?
         AND NOT EXISTS (SELECT 1 FROM session_tree st WHERE st.child_id = s.id)
       ORDER BY s.updated_at DESC`,
    )
    .all(key) as Array<{
    id: string;
    title: string;
    agent: AgentKind;
    model: string | null;
    started_at: number;
    updated_at: number;
    user_message_count: number;
    api_duration_ms: number | null;
    output: number;
    cost_usd: number | null;
    busy_ms: number | null;
    tool_errors: number;
    norm_model: string | null;
    effort: string | null;
    files_edited: number;
    first_prompt: string | null;
  }>;

  const anns = userDb ? userDb.getAnnotations(rows.map((r) => r.id)) : new Map();
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    agent: r.agent,
    model: r.norm_model || r.model || "(unknown model)",
    effort: r.effort,
    turns: r.user_message_count,
    durationMs: r.api_duration_ms ?? r.busy_ms ?? Math.max(r.updated_at - r.started_at, 0),
    output: r.output,
    costUsd: r.cost_usd,
    toolErrors: r.tool_errors,
    filesEdited: r.files_edited,
    updatedAt: r.updated_at,
    arenaWinner: anns.get(r.id)?.arenaWinner ?? false,
    firstPrompt: r.first_prompt,
  }));
}

export function getArena(db: SessionDb, filter: AnalyticsFilter, userDb?: UserDb | null) {
  const f = buildSessionFilter(filter, "s", true);
  const groups = db.db
    .prepare(
      `SELECT s.first_prompt_key AS key, COUNT(*) AS cnt, MAX(s.updated_at) AS latest_updated_at
       FROM sessions s
       ${f.where ? f.where + " AND" : "WHERE"} s.first_prompt_key IS NOT NULL
       GROUP BY s.first_prompt_key
       HAVING cnt >= 2
       ORDER BY latest_updated_at DESC
       LIMIT 50`,
    )
    .all(...f.params) as Array<{ key: string; cnt: number; latest_updated_at: number }>;

  return {
    groups: groups.map((g) => {
      const sessions = queryArenaSessions(db, g.key, userDb);
      const models = new Set(sessions.map((s) => s.model));
      const preview = (sessions[0]?.firstPrompt || sessions[0]?.title || "").slice(0, 200);
      return {
        key: g.key,
        promptPreview: preview,
        modelCount: models.size,
        sessionCount: sessions.length,
        latestUpdatedAt: g.latest_updated_at,
        sessions: sessions.map(({ firstPrompt: _fp, ...rest }) => rest),
      };
    }),
  };
}

export function getArenaDetail(
  db: SessionDb,
  indexer: SessionIndexer,
  key: string,
  userDb?: UserDb | null,
) {
  const sessions = queryArenaSessions(db, key, userDb);
  if (sessions.length === 0) return null;
  const preview = (sessions[0]?.firstPrompt || sessions[0]?.title || "").slice(0, 600);
  const models = new Set(sessions.map((s) => s.model));
  const enriched = sessions.slice(0, 12).map(({ firstPrompt: _fp, ...s }) => {
    const detail = indexer.getSessionDetail(s.id);
    const lastAssistant = detail?.messages
      ? [...detail.messages].reverse().find((m) => m.role === "assistant" && m.text.trim())
      : undefined;
    const lastReply = lastAssistant
      ? redactSecrets(lastAssistant.text.trim().slice(0, 600))
      : "";
    return { ...s, lastReply };
  });
  return {
    key,
    promptPreview: preview,
    modelCount: models.size,
    sessionCount: sessions.length,
    sessions: enriched,
  };
}

export function getFiles(
  db: SessionDb,
  opts: { path?: string; prefix?: string; limit?: number } & AnalyticsFilter,
) {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  const f = buildSessionFilter({ ...opts, includeChildren: true }, "s", false);

  if (opts.path || opts.prefix) {
    const conds = [
      ...f.conds,
      "t.kind IN ('read', 'edit', 'write')",
      "t.target IS NOT NULL",
    ];
    const params = [...f.params];
    if (opts.path) {
      conds.push("t.target = ?");
      params.push(opts.path);
    } else if (opts.prefix) {
      conds.push("t.target LIKE ? ESCAPE '\\'");
      params.push(`${escapeLike(opts.prefix)}%`);
    }
    const rows = db.db
      .prepare(
        `SELECT s.id, s.title, s.agent, s.project_name, s.cwd, s.updated_at,
                SUM(t.kind = 'read') AS reads,
                SUM(t.kind = 'edit') AS edits,
                SUM(t.kind = 'write') AS writes,
                COUNT(*) AS total_ops
         FROM tool_calls t
         JOIN sessions s ON s.id = t.session_id
         WHERE ${conds.join(" AND ")}
         GROUP BY s.id
         ORDER BY s.updated_at DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<{
      id: string;
      title: string;
      agent: AgentKind;
      project_name: string | null;
      cwd: string | null;
      updated_at: number;
      reads: number;
      edits: number;
      writes: number;
      total_ops: number;
    }>;
    return {
      query: opts.path || opts.prefix,
      sessions: rows.map((r) => ({
        sessionId: r.id,
        title: r.title,
        agent: r.agent,
        projectName: r.project_name,
        cwd: r.cwd,
        updatedAt: r.updated_at,
        reads: r.reads,
        edits: r.edits,
        writes: r.writes,
        totalOps: r.total_ops,
      })),
    };
  }

  const conds = [
    ...f.conds,
    "t.kind IN ('read', 'edit', 'write')",
    "t.target IS NOT NULL",
    "t.target != ''",
  ];
  const rows = db.db
    .prepare(
      `SELECT t.target,
              SUM(t.kind = 'read') AS reads,
              SUM(t.kind = 'edit') AS edits,
              SUM(t.kind = 'write') AS writes,
              COUNT(*) AS total_ops,
              COUNT(DISTINCT t.session_id) AS session_count,
              GROUP_CONCAT(DISTINCT s.agent) AS agents
       FROM tool_calls t
       JOIN sessions s ON s.id = t.session_id
       WHERE ${conds.join(" AND ")}
       GROUP BY t.target
       ORDER BY total_ops DESC
       LIMIT ?`,
    )
    .all(...f.params, limit) as Array<{
    target: string;
    reads: number;
    edits: number;
    writes: number;
    total_ops: number;
    session_count: number;
    agents: string | null;
  }>;

  return {
    files: rows.map((r) => ({
      path: r.target,
      reads: r.reads,
      edits: r.edits,
      writes: r.writes,
      totalOps: r.total_ops,
      sessionCount: r.session_count,
      agents: r.agents ? r.agents.split(",").sort() : [],
    })),
  };
}

export function getSkills(db: SessionDb, filter: AnalyticsFilter) {
  const f = buildSessionFilter({ ...filter, includeChildren: true }, "s", false);
  const conds = [...f.conds, "p.kind IN ('skill', 'command')", "p.tag IS NOT NULL"];
  const rows = db.db
    .prepare(
      `SELECT p.kind, p.tag, COUNT(*) AS cnt,
              COUNT(DISTINCT p.session_id) AS session_cnt,
              COUNT(DISTINCT COALESCE(s.project_root, s.cwd)) AS project_cnt,
              MAX(p.created_at) AS last_used_at
       FROM user_prompts p
       JOIN sessions s ON s.id = p.session_id
       WHERE ${conds.join(" AND ")}
       GROUP BY p.kind, p.tag
       ORDER BY cnt DESC, last_used_at DESC
       LIMIT 50`,
    )
    .all(...f.params) as Array<{
    kind: string;
    tag: string;
    cnt: number;
    session_cnt: number;
    project_cnt: number;
    last_used_at: number;
  }>;

  return {
    items: rows.map((r) => ({
      kind: r.kind,
      tag: r.tag,
      count: r.cnt,
      sessionCount: r.session_cnt,
      projectCount: r.project_cnt,
      lastUsedAt: r.last_used_at,
    })),
  };
}

function fileSizeSafe(p: string): number | null {
  if (!p || p === ":memory:") return null;
  try {
    return fs.statSync(p).size;
  } catch {
    return null;
  }
}

export function getDataHealth(
  db: SessionDb,
  indexer: SessionIndexer,
  userDb?: UserDb | null,
) {
  const agentStats = db.db
    .prepare(
      `SELECT agent, COUNT(*) AS indexed,
              SUM(CASE WHEN parser_version < ? THEN 1 ELSE 0 END) AS unupgraded,
              MAX(agent_version) AS latest_version
       FROM sessions
       GROUP BY agent`,
    )
    .all(PARSER_VERSION) as Array<{
    agent: AgentKind;
    indexed: number;
    unupgraded: number;
    latest_version: string | null;
  }>;
  const byAgentMap = new Map(agentStats.map((r) => [r.agent, r]));

  const statRows = db.db
    .prepare("SELECT agent, parse_stats FROM sessions WHERE parse_stats IS NOT NULL")
    .all() as Array<{ agent: AgentKind; parse_stats: string }>;
  const badByAgent = new Map<AgentKind, number>();
  const unknownCounts = new Map<string, number>();
  for (const r of statRows) {
    try {
      const ps = JSON.parse(r.parse_stats) as ParseStats;
      if (ps.badLines > 0) {
        badByAgent.set(r.agent, (badByAgent.get(r.agent) ?? 0) + ps.badLines);
      }
      for (const [k, v] of Object.entries(ps.unknownTypes || {})) {
        const key = `${r.agent}:${k}`;
        unknownCounts.set(key, (unknownCounts.get(key) ?? 0) + v);
      }
    } catch {
      // Ignore malformed parse_stats JSON.
    }
  }

  const agents = allAdapters.map((adapter) => {
    const dirs = adapter.watchDirs(indexer.homeDir).map((dir) => ({
      path: dir,
      exists: fs.existsSync(dir),
    }));
    const row = byAgentMap.get(adapter.agent);
    return {
      agent: adapter.agent,
      dirs,
      indexed: row?.indexed ?? 0,
      unupgraded: row?.unupgraded ?? 0,
      badLines: badByAgent.get(adapter.agent) ?? 0,
      latestVersion: row?.latest_version ?? null,
    };
  });

  const unknownTypesTop = [...unknownCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([type, count]) => ({ type, count }));

  return {
    parserVersion: PARSER_VERSION,
    agents,
    unknownTypesTop,
    dbSizeBytes: fileSizeSafe(db.dbPath),
    userDbSizeBytes: userDb ? fileSizeSafe(userDb.dbPath) : null,
    lastScanAt: indexer.lastScanAt,
    scanStatus: indexer.scanStatus,
  };
}
