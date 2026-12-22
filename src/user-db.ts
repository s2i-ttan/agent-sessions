import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PromptTemplate, SessionAnnotation } from "./types.ts";

export function defaultUserDbPath(indexDbPath: string): string {
  if (process.env.AGENT_SESSIONS_USER_DB) {
    return process.env.AGENT_SESSIONS_USER_DB;
  }
  if (indexDbPath === ":memory:") return ":memory:";
  return path.join(path.dirname(indexDbPath), "user.db");
}

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim());
  } catch {
    return [];
  }
}

type AnnotationRow = {
  session_id: string;
  starred: number;
  tags_json: string;
  note: string;
  custom_title: string | null;
  arena_winner: number;
  updated_at: number;
};

type TemplateRow = {
  id: string;
  title: string;
  body: string;
  category: string;
  tags_json: string;
  source_session_id: string | null;
  use_count: number;
  created_at: number;
  updated_at: number;
};

function rowToAnnotation(r: AnnotationRow): SessionAnnotation {
  return {
    sessionId: r.session_id,
    starred: r.starred === 1,
    tags: parseTags(r.tags_json),
    note: r.note,
    customTitle: r.custom_title,
    arenaWinner: r.arena_winner === 1,
    updatedAt: r.updated_at,
  };
}

function rowToTemplate(r: TemplateRow): PromptTemplate {
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    category: r.category,
    tags: parseTags(r.tags_json),
    sourceSessionId: r.source_session_id,
    useCount: r.use_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class UserDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly ownsDb: boolean;

  constructor(target: string | DatabaseSync) {
    if (typeof target === "string") {
      this.dbPath = target;
      if (target !== ":memory:") {
        fs.mkdirSync(path.dirname(target), { recursive: true });
      }
      this.db = new DatabaseSync(target);
      this.ownsDb = true;
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
      `);
    } else {
      this.dbPath = ":memory:";
      this.db = target;
      this.ownsDb = false;
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_annotations (
        session_id TEXT PRIMARY KEY,
        starred INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '',
        custom_title TEXT,
        arena_winner INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prompt_templates (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_session_id TEXT,
        use_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  getAnnotation(sessionId: string): SessionAnnotation | null {
    const row = this.db
      .prepare("SELECT * FROM session_annotations WHERE session_id = ?")
      .get(sessionId) as AnnotationRow | undefined;
    return row ? rowToAnnotation(row) : null;
  }

  getAnnotations(sessionIds: readonly string[]): Map<string, SessionAnnotation> {
    const map = new Map<string, SessionAnnotation>();
    if (sessionIds.length === 0) return map;
    const placeholders = sessionIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM session_annotations WHERE session_id IN (${placeholders})`)
      .all(...sessionIds) as AnnotationRow[];
    for (const r of rows) {
      map.set(r.session_id, rowToAnnotation(r));
    }
    return map;
  }

  getStarredIds(): string[] {
    const rows = this.db
      .prepare("SELECT session_id FROM session_annotations WHERE starred = 1")
      .all() as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  getIdsByTag(tag: string): string[] {
    const rows = this.db
      .prepare("SELECT session_id, tags_json FROM session_annotations")
      .all() as Array<{ session_id: string; tags_json: string }>;
    const needle = tag.trim().toLowerCase();
    return rows
      .filter((r) => parseTags(r.tags_json).some((t) => t.toLowerCase() === needle))
      .map((r) => r.session_id);
  }

  upsertAnnotation(
    sessionId: string,
    patch: Partial<{
      starred: boolean;
      tags: string[];
      note: string;
      customTitle: string | null;
      arenaWinner: boolean;
    }>,
  ): SessionAnnotation {
    const cur = this.getAnnotation(sessionId) ?? {
      sessionId,
      starred: false,
      tags: [],
      note: "",
      customTitle: null,
      arenaWinner: false,
      updatedAt: 0,
    };
    const next: SessionAnnotation = {
      sessionId,
      starred: patch.starred !== undefined ? Boolean(patch.starred) : cur.starred,
      tags:
        patch.tags !== undefined
          ? Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean)))
          : cur.tags,
      note: patch.note !== undefined ? String(patch.note) : cur.note,
      customTitle:
        patch.customTitle !== undefined
          ? (patch.customTitle?.trim() || null)
          : cur.customTitle,
      arenaWinner:
        patch.arenaWinner !== undefined ? Boolean(patch.arenaWinner) : cur.arenaWinner,
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO session_annotations (
          session_id, starred, tags_json, note, custom_title, arena_winner, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          starred = excluded.starred,
          tags_json = excluded.tags_json,
          note = excluded.note,
          custom_title = excluded.custom_title,
          arena_winner = excluded.arena_winner,
          updated_at = excluded.updated_at`,
      )
      .run(
        next.sessionId,
        next.starred ? 1 : 0,
        JSON.stringify(next.tags),
        next.note,
        next.customTitle,
        next.arenaWinner ? 1 : 0,
        next.updatedAt,
      );
    return next;
  }

  listTemplates(): PromptTemplate[] {
    const rows = this.db
      .prepare("SELECT * FROM prompt_templates ORDER BY use_count DESC, updated_at DESC")
      .all() as TemplateRow[];
    return rows.map(rowToTemplate);
  }

  createTemplate(input: {
    title: string;
    body: string;
    category?: string;
    tags?: string[];
    sourceSessionId?: string | null;
  }): PromptTemplate {
    const now = Date.now();
    const id = crypto.randomUUID();
    const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
    const category = input.category?.trim() || "general";
    const sourceSessionId = input.sourceSessionId?.trim() || null;
    this.db
      .prepare(
        `INSERT INTO prompt_templates (
          id, title, body, category, tags_json, source_session_id, use_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, input.title.trim(), input.body, category, JSON.stringify(tags), sourceSessionId, now, now);
    return {
      id,
      title: input.title.trim(),
      body: input.body,
      category,
      tags,
      sourceSessionId,
      useCount: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateTemplate(
    id: string,
    patch: Partial<{
      title: string;
      body: string;
      category: string;
      tags: string[];
      incrementUse: boolean;
    }>,
  ): PromptTemplate | null {
    const row = this.db
      .prepare("SELECT * FROM prompt_templates WHERE id = ?")
      .get(id) as TemplateRow | undefined;
    if (!row) return null;
    const cur = rowToTemplate(row);
    const title = patch.title !== undefined ? patch.title.trim() : cur.title;
    const body = patch.body !== undefined ? patch.body : cur.body;
    const category = patch.category !== undefined ? (patch.category.trim() || "general") : cur.category;
    const tags =
      patch.tags !== undefined
        ? Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean)))
        : cur.tags;
    const useCount = patch.incrementUse ? cur.useCount + 1 : cur.useCount;
    const updatedAt = Date.now();
    this.db
      .prepare(
        `UPDATE prompt_templates
         SET title = ?, body = ?, category = ?, tags_json = ?, use_count = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(title, body, category, JSON.stringify(tags), useCount, updatedAt, id);
    return { ...cur, title, body, category, tags, useCount, updatedAt };
  }

  deleteTemplate(id: string): boolean {
    const res = this.db.prepare("DELETE FROM prompt_templates WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }
}
