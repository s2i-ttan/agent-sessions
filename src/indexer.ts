import fs from "node:fs";
import os from "node:os";
import {
  adapterForPath,
  allAdapters,
  createAdapterContext,
} from "./adapters/index.ts";
import { enumeratePrompts, SessionDb } from "./db.ts";
import type {
  AdapterContext,
  AgentAdapter,
  ParsedSession,
  PromptOutlineItem,
  SessionAnnotation,
  SessionMetrics,
  SessionMeta,
  TurnDetail,
  UnifiedMessage,
} from "./types.ts";
import type { UserDb } from "./user-db.ts";

export type ScanSummary = {
  scanned: number;
  indexed: number;
  deleted: number;
  durationMs: number;
};

export type ScanStatus = {
  running: boolean;
  done: number;
  total: number;
};

export type SessionDetail = {
  session: SessionMeta;
  metrics: SessionMetrics | null;
  children: ReturnType<SessionDb["getChildSummaries"]>;
  parent: ReturnType<SessionDb["getParentSummary"]>;
  annotation: SessionAnnotation | null;
  outline: PromptOutlineItem[];
  totalMessages: number;
  messages: UnifiedMessage[];
  parsed?: ParsedSession;
};

const MAX_TURN_CHARS = 6_000;

export class SessionIndexer {
  readonly db: SessionDb;
  readonly homeDir: string;
  readonly userDb: UserDb | null;
  private readonly detailCache = new Map<string, ParsedSession>();
  private readonly listeners = new Set<() => void>();
  private scanning = false;
  lastScanAt = 0;
  scanStatus: ScanStatus = { running: false, done: 0, total: 0 };

  constructor(db: SessionDb, homeDir = os.homedir(), userDb: UserDb | null = null) {
    this.db = db;
    this.homeDir = homeDir;
    this.userDb = userDb;
  }

  onUpdate(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitUpdate(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private discoverAll(): {
    entries: Array<{ adapter: AgentAdapter; filePath: string }>;
    completeAgents: Set<string>;
  } {
    const entries: Array<{ adapter: AgentAdapter; filePath: string }> = [];
    const completeAgents = new Set<string>();
    for (const adapter of allAdapters) {
      const res = adapter.discoverFilesDetailed
        ? adapter.discoverFilesDetailed(this.homeDir)
        : { files: adapter.discoverFiles(this.homeDir), complete: true, dirExists: true, readErrors: 0 };
      if (res.complete) completeAgents.add(adapter.agent);
      for (const filePath of res.files) {
        entries.push({ adapter, filePath });
      }
    }
    return { entries, completeAgents };
  }

  private processDiscoveredFile(
    adapter: AgentAdapter,
    filePath: string,
    existing: Map<string, { id: string; fileMtime: number; fileSize: number }>,
    ctx: AdapterContext,
  ): "skipped" | "indexed" | "deleted" {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return "skipped";
    }
    const mtime = Math.floor(stat.mtimeMs);
    const prev = existing.get(filePath);
    if (prev && prev.fileMtime === mtime && prev.fileSize === stat.size) {
      return "skipped";
    }
    const parsed = adapter.parseFile(
      filePath,
      { mtimeMs: stat.mtimeMs, size: stat.size },
      ctx,
    );
    if (!parsed || parsed.meta.messageCount === 0) {
      if (prev) {
        this.db.deleteBySourcePath(filePath);
        return "deleted";
      }
      return "skipped";
    }
    this.db.upsertSession(parsed);
    return "indexed";
  }

  private pruneMissing(
    existing: Map<string, { id: string; fileMtime: number; fileSize: number }>,
    seenPaths: Set<string>,
    completeAgents: Set<string>,
  ): number {
    let deleted = 0;
    for (const sourcePath of existing.keys()) {
      if (seenPaths.has(sourcePath)) continue;
      // Only delete missing entries when the owning agent directory scanned without read errors.
      const owner = adapterForPath(sourcePath, this.homeDir);
      if (owner && !completeAgents.has(owner.agent)) continue;
      if (this.db.deleteBySourcePath(sourcePath)) deleted++;
    }
    return deleted;
  }

  scanAll(): ScanSummary {
    if (this.scanning) {
      return { scanned: 0, indexed: 0, deleted: 0, durationMs: 0 };
    }
    this.scanning = true;
    const t0 = Date.now();
    let indexed = 0;
    let deleted = 0;
    let scanned = 0;

    try {
      const ctx = createAdapterContext(this.homeDir);
      const existing = this.db.getFileStateMap();
      const { entries, completeAgents } = this.discoverAll();
      const seenPaths = new Set<string>();
      this.scanStatus = { running: true, done: 0, total: entries.length };

      for (const { adapter, filePath } of entries) {
        seenPaths.add(filePath);
        scanned++;
        const outcome = this.processDiscoveredFile(adapter, filePath, existing, ctx);
        if (outcome === "indexed") indexed++;
        else if (outcome === "deleted") deleted++;
        this.scanStatus.done = scanned;
      }

      deleted += this.pruneMissing(existing, seenPaths, completeAgents);
      this.lastScanAt = Date.now();
      if (indexed > 0 || deleted > 0) this.emitUpdate();
    } finally {
      this.scanning = false;
      this.scanStatus = { running: false, done: scanned, total: scanned };
    }

    return { scanned, indexed, deleted, durationMs: Date.now() - t0 };
  }

  async scanAllAsync(): Promise<ScanSummary> {
    if (this.scanning) {
      return { scanned: 0, indexed: 0, deleted: 0, durationMs: 0 };
    }
    this.scanning = true;
    const t0 = Date.now();
    let indexed = 0;
    let deleted = 0;
    let scanned = 0;

    try {
      const ctx = createAdapterContext(this.homeDir);
      const existing = this.db.getFileStateMap();
      const { entries, completeAgents } = this.discoverAll();
      const seenPaths = new Set<string>();
      this.scanStatus = { running: true, done: 0, total: entries.length };

      for (const { adapter, filePath } of entries) {
        seenPaths.add(filePath);
        scanned++;
        const prev = existing.get(filePath);
        let needsYield = false;
        try {
          const s = fs.statSync(filePath);
          needsYield = !(prev && prev.fileMtime === Math.floor(s.mtimeMs) && prev.fileSize === s.size);
        } catch {
          needsYield = false;
        }
        if (needsYield) {
          await new Promise<void>((r) => setImmediate(r));
        }
        const outcome = this.processDiscoveredFile(adapter, filePath, existing, ctx);
        if (outcome === "indexed") indexed++;
        else if (outcome === "deleted") deleted++;
        this.scanStatus.done = scanned;
      }

      deleted += this.pruneMissing(existing, seenPaths, completeAgents);
      this.lastScanAt = Date.now();
      if (indexed > 0 || deleted > 0) this.emitUpdate();
    } finally {
      this.scanning = false;
      this.scanStatus = { running: false, done: scanned, total: scanned };
    }

    return { scanned, indexed, deleted, durationMs: Date.now() - t0 };
  }

  indexFile(filePath: string): boolean {
    const adapter = adapterForPath(filePath, this.homeDir);
    if (!adapter) return false;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      // Only remove indexed rows on ENOENT; transient permission/IO errors preserve old data.
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        const removed = this.db.deleteBySourcePath(filePath);
        if (removed) this.emitUpdate();
        return removed;
      }
      return false;
    }

    if (!stat.isFile()) return false;
    const ctx = createAdapterContext(this.homeDir);
    const parsed = adapter.parseFile(
      filePath,
      { mtimeMs: stat.mtimeMs, size: stat.size },
      ctx,
    );

    if (!parsed || parsed.meta.messageCount === 0) {
      const removed = this.db.deleteBySourcePath(filePath);
      if (removed) this.emitUpdate();
      return false;
    }

    this.db.upsertSession(parsed);
    this.emitUpdate();
    return true;
  }

  private loadParsed(id: string): { meta: SessionMeta; parsed: ParsedSession | null } | null {
    const meta = this.db.getById(id);
    if (!meta) return null;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(meta.sourcePath);
    } catch {
      return { meta, parsed: null };
    }

    const mtime = Math.floor(stat.mtimeMs);
    const cacheKey = `${meta.sourcePath}:${mtime}:${stat.size}`;
    const cached = this.detailCache.get(cacheKey);
    if (cached) {
      this.detailCache.delete(cacheKey);
      this.detailCache.set(cacheKey, cached);
      return { meta, parsed: cached };
    }

    const adapter = adapterForPath(meta.sourcePath, this.homeDir);
    if (!adapter) return { meta, parsed: null };

    const ctx = createAdapterContext(this.homeDir);
    const parsed = adapter.parseFile(
      meta.sourcePath,
      { mtimeMs: stat.mtimeMs, size: stat.size },
      ctx,
    );
    if (!parsed) return { meta, parsed: null };

    if (mtime !== meta.fileMtime || stat.size !== meta.fileSize) {
      this.db.upsertSession(parsed);
    }

    this.detailCache.set(cacheKey, parsed);
    if (this.detailCache.size > 30) {
      const oldestKey = this.detailCache.keys().next().value;
      if (oldestKey) this.detailCache.delete(oldestKey);
    }

    return { meta, parsed };
  }

  getSessionDetail(
    id: string,
    opts?: { offset?: number; limit?: number; includeParsed?: boolean },
  ): SessionDetail | null {
    const loaded = this.loadParsed(id);
    if (!loaded) return null;

    const { meta, parsed } = loaded;
    const allMessages = parsed?.messages ?? [];
    const totalMessages = allMessages.length;
    const offset = Math.max(opts?.offset ?? 0, 0);
    const messages =
      opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
        ? allMessages.slice(offset, offset + Math.floor(opts.limit))
        : allMessages;

    const sessionMeta: SessionMeta = parsed
      ? {
          ...meta,
          ...parsed.meta,
          tokensByModel:
            parsed.tokensByModel.size > 0
              ? Object.fromEntries(parsed.tokensByModel)
              : undefined,
          projectionRev: parsed.projectionRev,
          parentRef: parsed.parentRef,
          projectRoot: parsed.projectRoot,
          projectSource: parsed.projectSource,
          firstPromptKey: parsed.firstPromptKey,
          reportedCostUsd: parsed.reportedCostUsd,
          apiDurationMs: parsed.apiDurationMs,
          toolDurationMs: parsed.toolDurationMs,
          linesAdded: parsed.linesAdded,
          linesRemoved: parsed.linesRemoved,
          compactionCount: parsed.compactionCount,
          maxErrorStreak: parsed.maxErrorStreak,
          agentVersion: parsed.agentVersion,
          parseStats: parsed.parseStats,
        }
      : meta;

    const outline: PromptOutlineItem[] = parsed
      ? enumeratePrompts(allMessages, sessionMeta, Boolean(parsed.parentRef)).map((p) => ({
          seq: p.seq,
          messageIndex: p.messageIndex,
          preview: p.cleaned.replace(/\s+/g, " ").slice(0, 120),
          createdAt: p.createdAt,
          kind: p.kind,
        }))
      : [];

    const result: SessionDetail = {
      session: sessionMeta,
      metrics: this.db.getSessionMetrics(id),
      children: this.db.getChildSummaries(id),
      parent: this.db.getParentSummary(id),
      annotation: this.userDb?.getAnnotation(id) ?? null,
      outline,
      totalMessages,
      messages,
    };
    if (opts?.includeParsed && parsed) result.parsed = parsed;
    return result;
  }

  getTurn(ref: {
    sessionId: string;
    seq: number;
    rev?: string;
  }):
    | { ok: true; turn: TurnDetail }
    | { ok: false; status: 400 | 404 | 409; error: string; currentRev?: string } {
    if (!Number.isSafeInteger(ref.seq) || ref.seq < 0) {
      return { ok: false, status: 400, error: "seq must be a non-negative integer" };
    }
    const loaded = this.loadParsed(ref.sessionId);
    if (!loaded || !loaded.parsed) {
      return { ok: false, status: 404, error: "Session not found" };
    }
    const { meta, parsed } = loaded;
    const currentRev = parsed.projectionRev;
    if (ref.rev && ref.rev !== currentRev) {
      return { ok: false, status: 409, error: "stale_rev", currentRev };
    }
    if (ref.rev && meta.projectionRev && ref.rev !== meta.projectionRev) {
      return { ok: false, status: 409, error: "stale_rev", currentRev };
    }

    const prompts = enumeratePrompts(
      parsed.messages,
      parsed.meta,
      Boolean(parsed.parentRef),
    );
    const idx = prompts.findIndex((p) => p.seq === ref.seq);
    if (idx < 0) {
      return { ok: false, status: 404, error: "Turn not found" };
    }
    const target = prompts[idx];
    const startIdx = target.messageIndex;
    let endIdx = parsed.messages.length;
    for (let i = startIdx + 1; i < parsed.messages.length; i++) {
      if (parsed.messages[i].role === "user") {
        endIdx = i;
        break;
      }
    }

    const assistantTexts: string[] = [];
    let toolCallCount = 0;
    let toolErrorCount = 0;
    for (let i = startIdx + 1; i < endIdx; i++) {
      const m = parsed.messages[i];
      if (m.role === "assistant") {
        if (m.text.trim()) assistantTexts.push(m.text.trim());
        if (m.toolCalls?.length) toolCallCount += m.toolCalls.length;
      } else if (m.role === "tool") {
        if (/is_error|exit code[:\s]+[1-9]|"status"\s*:\s*"error"/i.test(m.text)) {
          toolErrorCount++;
        }
      }
    }

    // Use parsed tool events when timestamps fall within the turn window for accurate error counts.
    if (parsed.tools.length > 0) {
      const turnStartTs = parsed.messages[startIdx].timestamp;
      const turnEndTs = endIdx < parsed.messages.length ? parsed.messages[endIdx].timestamp : Infinity;
      if (turnStartTs !== null) {
        let errs = 0;
        for (const t of parsed.tools) {
          if (t.ts !== null && t.ts >= turnStartTs && t.ts < (turnEndTs ?? Infinity) && t.status === "error") {
            errs++;
          }
        }
        toolErrorCount = Math.max(toolErrorCount, errs);
      }
    }

    const replyState =
      assistantTexts.length > 0
        ? "text_observed"
        : toolCallCount > 0
          ? "tools_only"
          : "no_reply";
    const lastReply = assistantTexts.at(-1) ?? "";
    let question = target.cleaned;
    let reply = lastReply;
    let truncated = false;

    if (question.length + reply.length > MAX_TURN_CHARS) {
      truncated = true;
      const qBudget = Math.min(question.length, 3000);
      question = question.slice(0, qBudget);
      const rBudget = Math.max(MAX_TURN_CHARS - question.length, 500);
      if (reply.length > rBudget) {
        reply = reply.slice(0, rBudget) + "\n… [truncated]";
      }
    }

    return {
      ok: true,
      turn: {
        ref: { sessionId: ref.sessionId, seq: ref.seq, rev: currentRev },
        sessionTitle: parsed.meta.title,
        agent: parsed.meta.agent,
        cwd: parsed.meta.cwd,
        projectRoot: parsed.projectRoot,
        createdAt: target.createdAt,
        question,
        reply,
        replyState,
        assistantTextCount: assistantTexts.length,
        toolCallCount,
        toolErrorCount,
        omittedAssistantTexts: Math.max(assistantTexts.length - 1, 0),
        truncated,
        previousSeq: idx > 0 ? prompts[idx - 1].seq : null,
        nextSeq: idx + 1 < prompts.length ? prompts[idx + 1].seq : null,
        messageIndex: startIdx,
      },
    };
  }
}
