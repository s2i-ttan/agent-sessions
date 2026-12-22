// Shared by Agent Sessions MCP, Pi adapter, and local Pi extension. No disk or network access.
export type PiEntry = {
  id: string;
  parentId?: string | null;
  type: string;
  timestamp?: unknown;
  summary?: unknown;
  modelId?: unknown;
  thinkingLevel?: unknown;
  message?: {
    role: string;
    content?: unknown;
    toolName?: string;
    timestamp?: unknown;
    model?: unknown;
    usage?: unknown;
    durationMs?: unknown;
    stopReason?: unknown;
    isError?: unknown;
    toolCallId?: unknown;
    toolsAdded?: unknown;
    thinkingLevel?: unknown;
  };
  targetId?: string;
  replacement?: { content: unknown } | null;
};

export type PiResolvedBranch = {
  entries: PiEntry[];
  edits: Map<string, unknown>; // targetId -> latest replacement content (undefined means deleted)
  branchVerified: boolean; // true = verified via parentId chain; false = legacy no-parentId fallback or broken
  parseError?: string;
};

// A Pi file can contain abandoned branches. Follow the latest saved leaf, not file order.
export function savedPiBranch(records: unknown[], sessionId: string): PiEntry[] {
  const [header, ...entries] = records as PiEntry[];
  if (header?.type !== "session" || header.id !== sessionId) throw new Error("Pi session mismatch");
  const byId = new Map<string, PiEntry>();
  for (const entry of entries) {
    if (!entry?.id || typeof entry.id !== "string" || byId.has(entry.id) ||
        (entry.parentId !== null && typeof entry.parentId !== "string")) {
      throw new Error("Invalid Pi history");
    }
    byId.set(entry.id, entry);
  }
  const branch: PiEntry[] = [];
  let id: string | null = entries.at(-1)?.id ?? null;
  while (id !== null) {
    const entry = byId.get(id);
    if (!entry) throw new Error("Broken Pi branch");
    byId.delete(id);
    branch.push(entry);
    id = entry.parentId ?? null;
  }
  return branch.reverse();
}

function collectEdits(branch: readonly PiEntry[]): Map<string, unknown> {
  const edits = new Map<string, unknown>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "context_edit" && e.targetId && !edits.has(e.targetId)) {
      edits.set(e.targetId, e.replacement?.content);
    }
  }
  return edits;
}

export function resolvePiVisibleEntries(
  records: unknown[],
  sessionId?: string,
): PiResolvedBranch {
  if (records.length === 0) {
    return { entries: [], edits: new Map(), branchVerified: false };
  }
  const first = records[0] as PiEntry | undefined;
  const hasHeader = first?.type === "session";
  const body = (hasHeader ? records.slice(1) : records).filter(
    (r): r is PiEntry => Boolean(r && typeof r === "object"),
  );
  const hasParentChain = body.some((e) => Object.hasOwn(e, "parentId"));

  if (hasHeader && hasParentChain) {
    const targetId = sessionId || (typeof first.id === "string" ? first.id : "");
    try {
      const entries = savedPiBranch(records, targetId);
      return { entries, edits: collectEdits(entries), branchVerified: true };
    } catch (err) {
      // Do not expose abandoned branch contents when the parentId chain is corrupted.
      return {
        entries: [],
        edits: new Map(),
        branchVerified: false,
        parseError: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Legacy pre-parentId format: fall back to file order and still respect context_edit.
  return {
    entries: body,
    edits: collectEdits(body),
    branchVerified: false,
  };
}

function visibleText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(b => b?.type === "text" && typeof b.text === "string")
    .map(b => b.text).join("\n");
}

export function* visibleMessages(branch: readonly PiEntry[], ids?: ReadonlySet<string>) {
  const edits = new Map<string, unknown>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "context_edit" && e.targetId && !edits.has(e.targetId)) {
      edits.set(e.targetId, e.replacement?.content);
    }
    const msg = e.message;
    if (e.type !== "message" || !msg || (ids && !ids.has(e.id))) continue;
    if (!["user", "assistant", "toolResult"].includes(msg.role) || msg.toolName === "search_messages") continue;
    const text = visibleText(edits.has(e.id) ? edits.get(e.id) : msg.content);
    if (text) yield { entryId: e.id, role: msg.role, tool: msg.toolName, text };
  }
}

export function searchMessages(
  branch: readonly PiEntry[],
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

  const needle = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const matches = [];
  let skipped = 0;
  const ids = entryId ? new Set([entryId]) : undefined;
  const history = visibleMessages(branch, ids);
  let current = history.next();
  let newer: string | undefined;
  while (!current.done) {
    const message = current.value;
    const { text } = message;
    const newerEntryId = newer;
    newer = message.entryId;
    current = history.next();
    const hit = entryId ? offset : text.search(needle);
    if (hit < 0 || hit >= text.length) continue;
    if (!entryId && skipped++ < offset) continue;
    if (matches.length === 5) return { matches, nextOffset: offset + 5 };
    let start = entryId ? offset : Math.max(0, hit - 300);
    if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
    let end = Math.min(start + (entryId ? 6000 : 1000), text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    matches.push({
      ...message, offset: start, text: text.slice(start, end), length: text.length,
      newerEntryId, olderEntryId: current.done ? undefined : current.value.entryId,
    });
    if (entryId) return { matches, nextOffset: end < text.length ? end : undefined };
  }
  return { matches };
}
