import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AnalyticsFilter,
  getArena,
  getArenaDetail,
  getDaily,
  getDataHealth,
  getFiles,
  getFriction,
  getHeatmap,
  getModels,
  getOverview,
  getRoutes,
  getSkills,
  getTools,
} from "./analytics.ts";
import { defaultDbPath, SessionDb } from "./db.ts";
import { exportSessionMarkdown, exportTurnMarkdown } from "./export.ts";
import { SessionIndexer } from "./indexer.ts";
import type { AgentKind, PromptKind } from "./types.ts";
import { defaultUserDbPath, UserDb } from "./user-db.ts";
import { SessionWatcher } from "./watcher.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4789);
const VALID_AGENTS = new Set<AgentKind>(["claude", "codex", "pi", "agy"]);
const VALID_PROMPT_KINDS = new Set<string>([
  "interrupt",
  "command",
  "skill",
  "shell",
  "notification",
  "delegated",
  "attachment",
  "short",
  "substantive",
  "all",
]);

const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const ALLOWED_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "..", "web");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(
  res: http.ServerResponse,
  status: number,
  data: unknown,
): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendText(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  cacheControl = "no-store",
): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
  });
  res.end(body);
}

function serveStatic(res: http.ServerResponse, relPath: string): void {
  const cleanRel = relPath === "/" ? "index.html" : relPath.replace(/^\/+/, "");
  const fullPath = path.resolve(WEB_DIR, cleanRel);
  if (!fullPath.startsWith(WEB_DIR + path.sep) && fullPath !== path.join(WEB_DIR, "index.html")) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  try {
    const content = fs.readFileSync(fullPath);
    const ext = path.extname(fullPath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(content);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

function parseFilter(sp: URLSearchParams): AnalyticsFilter {
  const agentParam = sp.get("agent")?.trim() ?? "";
  const agent = VALID_AGENTS.has(agentParam as AgentKind)
    ? (agentParam as AgentKind)
    : undefined;
  const project = sp.get("project")?.trim() || undefined;
  const fromStr = sp.get("from");
  const toStr = sp.get("to");
  const from = fromStr && Number.isFinite(Number(fromStr)) ? Number(fromStr) : undefined;
  const to = toStr && Number.isFinite(Number(toStr)) ? Number(toStr) : undefined;
  const includeArchived = sp.get("includeArchived") !== "false";
  const includeChildrenParam = sp.get("includeChildren");
  const includeChildren =
    includeChildrenParam === "true"
      ? true
      : includeChildrenParam === "false"
        ? false
        : undefined;
  return { agent, project, from, to, includeArchived, includeChildren };
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 64_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(new Error("Expected JSON object"));
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function createAppServer(options?: {
  dbPath?: string;
  userDbPath?: string;
  homeDir?: string;
  enableWatcher?: boolean;
}) {
  const resolvedDbPath = options?.dbPath ?? defaultDbPath();
  const db = new SessionDb(resolvedDbPath);
  const resolvedUserDbPath =
    options?.userDbPath ?? defaultUserDbPath(resolvedDbPath);
  const userDb = new UserDb(
    resolvedDbPath === ":memory:" && !options?.userDbPath
      ? db.db
      : resolvedUserDbPath,
  );
  const indexer = new SessionIndexer(db, options?.homeDir, userDb);
  const sseClients = new Set<http.ServerResponse>();

  const broadcastUpdate = () => {
    const payload = `data: ${JSON.stringify({ type: "updated", ts: Date.now() })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  indexer.onUpdate(broadcastUpdate);

  const watcher =
    options?.enableWatcher === false ? null : new SessionWatcher(indexer);

  const server = http.createServer(async (req, res) => {
    // Defense against DNS rebinding and cross-origin state-changing requests.
    const hostHeader = req.headers.host ?? "";
    if (!ALLOWED_HOST_RE.test(hostHeader)) {
      sendJson(res, 403, { error: "Forbidden host" });
      return;
    }

    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGIN_RE.test(origin)) {
        sendJson(res, 403, { error: "Forbidden origin" });
        return;
      }
    }

    const reqUrl = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
    const pathname = reqUrl.pathname;
    const sp = reqUrl.searchParams;

    try {
      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          uptime: Math.floor(process.uptime()),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/stats") {
        sendJson(res, 200, {
          ...db.getStats(),
          lastScanAt: indexer.lastScanAt,
          scanStatus: indexer.scanStatus,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/routes") {
        sendJson(res, 200, getRoutes(db, parseFilter(sp)));
        return;
      }

      if (method === "GET" && pathname === "/api/analytics/overview") {
        sendJson(res, 200, getOverview(db, parseFilter(sp)));
        return;
      }
      if (method === "GET" && pathname === "/api/analytics/daily") {
        sendJson(res, 200, getDaily(db, parseFilter(sp)));
        return;
      }
      if (method === "GET" && pathname === "/api/analytics/heatmap") {
        sendJson(res, 200, getHeatmap(db, parseFilter(sp)));
        return;
      }
      if (method === "GET" && pathname === "/api/analytics/models") {
        sendJson(res, 200, getModels(db, parseFilter(sp)));
        return;
      }
      if (method === "GET" && pathname === "/api/analytics/tools") {
        sendJson(res, 200, getTools(db, parseFilter(sp)));
        return;
      }
      if (method === "GET" && pathname === "/api/analytics/friction") {
        sendJson(res, 200, getFriction(db, parseFilter(sp)));
        return;
      }
      if (method === "GET" && pathname === "/api/analytics/arena") {
        sendJson(res, 200, getArena(db, parseFilter(sp), userDb));
        return;
      }
      if (method === "GET" && pathname.startsWith("/api/analytics/arena/")) {
        const key = decodeSegment(pathname.slice("/api/analytics/arena/".length));
        if (!key) {
          sendJson(res, 400, { error: "Invalid arena key" });
          return;
        }
        const detail = getArenaDetail(db, indexer, key, userDb);
        if (!detail) {
          sendJson(res, 404, { error: "Arena group not found" });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }

      if (method === "GET" && pathname === "/api/files") {
        const limitStr = sp.get("limit");
        const limit = limitStr && Number.isFinite(Number(limitStr)) ? Number(limitStr) : 30;
        sendJson(
          res,
          200,
          getFiles(db, {
            ...parseFilter(sp),
            path: sp.get("path")?.trim() || undefined,
            prefix: sp.get("prefix")?.trim() || undefined,
            limit,
          }),
        );
        return;
      }

      if (method === "GET" && pathname === "/api/health/data") {
        sendJson(res, 200, getDataHealth(db, indexer, userDb));
        return;
      }

      if (method === "GET" && pathname === "/api/prompts/skills") {
        sendJson(res, 200, getSkills(db, parseFilter(sp)));
        return;
      }

      if (method === "GET" && pathname === "/api/prompts") {
        const f = parseFilter(sp);
        const kindParam = sp.get("kind")?.trim() ?? "";
        const kind = VALID_PROMPT_KINDS.has(kindParam)
          ? (kindParam as PromptKind | "all")
          : undefined;
        const limitStr = sp.get("limit");
        const offsetStr = sp.get("offset");
        const topLimitStr = sp.get("topLimit");
        const minSessStr = sp.get("minSessions");
        const limit = limitStr ? Number(limitStr) : 50;
        const offset = offsetStr ? Number(offsetStr) : 0;
        const topLimit = topLimitStr ? Number(topLimitStr) : 20;
        const minSessions = minSessStr ? Number(minSessStr) : undefined;

        sendJson(
          res,
          200,
          db.queryPrompts({
            agent: f.agent,
            project: f.project,
            cwd: sp.get("cwd")?.trim() || undefined,
            unmapped: sp.get("unmapped") === "true",
            kind,
            minSessions: Number.isFinite(minSessions) ? minSessions : undefined,
            q: sp.get("q") ?? undefined,
            from: f.from,
            to: f.to,
            limit: Number.isFinite(limit) ? limit : 50,
            offset: Number.isFinite(offset) ? offset : 0,
            topLimit: Number.isFinite(topLimit) ? topLimit : 20,
          }),
        );
        return;
      }

      if (method === "GET" && pathname === "/api/sessions") {
        const f = parseFilter(sp);
        const limitStr = sp.get("limit");
        const offsetStr = sp.get("offset");
        const limit = limitStr ? Number(limitStr) : 50;
        const offset = offsetStr ? Number(offsetStr) : 0;
        const sortParam = sp.get("sort");
        const sort =
          sortParam === "cost" || sortParam === "relevance" ? sortParam : "updated";
        const starredOnly = sp.get("starred") === "true";
        const tagFilter = sp.get("tag")?.trim() || "";

        let onlyIds: string[] | undefined;
        if (starredOnly) {
          onlyIds = userDb.getStarredIds();
        }
        if (tagFilter) {
          const tagged = new Set(userDb.getIdsByTag(tagFilter));
          onlyIds = onlyIds ? onlyIds.filter((id) => tagged.has(id)) : [...tagged];
        }

        const result = db.querySessions({
          agent: f.agent,
          project: f.project,
          q: sp.get("q") ?? undefined,
          from: f.from,
          to: f.to,
          includeArchived: f.includeArchived,
          includeChildren: f.includeChildren === true,
          sort,
          onlyIds,
          limit: Number.isFinite(limit) ? limit : 50,
          offset: Number.isFinite(offset) ? offset : 0,
        });
        const anns = userDb.getAnnotations(result.items.map((s) => s.id));
        const items = result.items.map((s) => {
          const ann = anns.get(s.id);
          return ann
            ? {
                ...s,
                starred: ann.starred,
                tags: ann.tags,
                note: ann.note,
                customTitle: ann.customTitle,
                arenaWinner: ann.arenaWinner,
              }
            : s;
        });
        sendJson(res, 200, { items, total: result.total });
        return;
      }

      if (pathname.startsWith("/api/sessions/")) {
        const rest = pathname.slice("/api/sessions/".length);

        const annMatch = rest.match(/^([^/]+)\/annotation$/);
        if (annMatch) {
          const id = decodeSegment(annMatch[1]);
          if (!id) {
            sendJson(res, 400, { error: "Invalid session id" });
            return;
          }
          if (method === "GET") {
            sendJson(
              res,
              200,
              userDb.getAnnotation(id) ?? {
                sessionId: id,
                starred: false,
                tags: [],
                note: "",
                customTitle: null,
                arenaWinner: false,
                updatedAt: 0,
              },
            );
            return;
          }
          if (method === "PUT") {
            const body = await readJsonBody(req);
            const patch: Parameters<UserDb["upsertAnnotation"]>[1] = {};
            if (typeof body.starred === "boolean") patch.starred = body.starred;
            if (Array.isArray(body.tags)) {
              patch.tags = body.tags.filter((t): t is string => typeof t === "string");
            }
            if (typeof body.note === "string") patch.note = body.note;
            if (body.customTitle === null || typeof body.customTitle === "string") {
              patch.customTitle = body.customTitle;
            }
            if (typeof body.arenaWinner === "boolean") patch.arenaWinner = body.arenaWinner;
            sendJson(res, 200, userDb.upsertAnnotation(id, patch));
            return;
          }
        }

        const turnMatch = rest.match(/^([^/]+)\/turns\/(\d+)$/);
        if (method === "GET" && turnMatch) {
          const id = decodeSegment(turnMatch[1]);
          if (!id) {
            sendJson(res, 400, { error: "Invalid session id" });
            return;
          }
          const seq = Number(turnMatch[2]);
          const rev = sp.get("rev")?.trim() || undefined;
          const result = indexer.getTurn({ sessionId: id, seq, rev });
          if (!result.ok) {
            sendJson(
              res,
              result.status,
              result.currentRev
                ? { error: result.error, currentRev: result.currentRev }
                : { error: result.error },
            );
            return;
          }
          if (sp.get("format") === "markdown") {
            const redact = sp.get("redact") !== "false";
            sendText(
              res,
              200,
              "text/markdown; charset=utf-8",
              exportTurnMarkdown(result.turn, 12_000, redact),
            );
            return;
          }
          sendJson(res, 200, result.turn);
          return;
        }

        if (method === "GET" && rest.endsWith("/export")) {
          const rawId = rest.slice(0, -"/export".length);
          const id = decodeSegment(rawId);
          if (!id) {
            sendJson(res, 400, { error: "Invalid session id" });
            return;
          }
          const detail = indexer.getSessionDetail(id, { includeParsed: true });
          if (!detail) {
            sendJson(res, 404, { error: "Session not found" });
            return;
          }
          const modeParam = sp.get("mode");
          const mode = modeParam === "full" ? "full" : "handoff";
          const redact = sp.get("redact") !== "false";
          const md = exportSessionMarkdown(
            detail.session,
            detail.messages,
            mode,
            undefined,
            {
              tools: detail.parsed?.tools,
              metrics: detail.metrics,
              annotation: detail.annotation,
              redact,
            },
          );
          sendText(res, 200, "text/markdown; charset=utf-8", md);
          return;
        }

        if (method === "GET" && !rest.includes("/")) {
          const id = decodeSegment(rest);
          if (!id) {
            sendJson(res, 400, { error: "Invalid session id" });
            return;
          }
          const offsetStr = sp.get("offset");
          const limitStr = sp.get("limit");
          const offset = offsetStr && Number.isFinite(Number(offsetStr)) ? Number(offsetStr) : undefined;
          const limit = limitStr && Number.isFinite(Number(limitStr)) ? Number(limitStr) : undefined;
          const detail = indexer.getSessionDetail(id, { offset, limit });
          if (!detail) {
            sendJson(res, 404, { error: "Session not found" });
            return;
          }
          sendJson(res, 200, detail);
          return;
        }
      }

      if (pathname === "/api/templates") {
        if (method === "GET") {
          sendJson(res, 200, { items: userDb.listTemplates() });
          return;
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const title = typeof body.title === "string" ? body.title.trim() : "";
          const tplBody = typeof body.body === "string" ? body.body : "";
          if (!title || !tplBody) {
            sendJson(res, 400, { error: "title and body are required" });
            return;
          }
          const tpl = userDb.createTemplate({
            title,
            body: tplBody,
            category: typeof body.category === "string" ? body.category : undefined,
            tags: Array.isArray(body.tags)
              ? body.tags.filter((t): t is string => typeof t === "string")
              : undefined,
            sourceSessionId:
              typeof body.sourceSessionId === "string" ? body.sourceSessionId : null,
          });
          sendJson(res, 201, tpl);
          return;
        }
      }

      if (pathname.startsWith("/api/templates/")) {
        const id = decodeSegment(pathname.slice("/api/templates/".length));
        if (!id || id.includes("/")) {
          sendJson(res, 400, { error: "Invalid template id" });
          return;
        }
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const updated = userDb.updateTemplate(id, {
            title: typeof body.title === "string" ? body.title : undefined,
            body: typeof body.body === "string" ? body.body : undefined,
            category: typeof body.category === "string" ? body.category : undefined,
            tags: Array.isArray(body.tags)
              ? body.tags.filter((t): t is string => typeof t === "string")
              : undefined,
            incrementUse: body.incrementUse === true,
          });
          if (!updated) {
            sendJson(res, 404, { error: "Template not found" });
            return;
          }
          sendJson(res, 200, updated);
          return;
        }
        if (method === "DELETE") {
          const ok = userDb.deleteTemplate(id);
          if (!ok) {
            sendJson(res, 404, { error: "Template not found" });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (method === "POST" && pathname === "/api/rescan") {
        const summary = await indexer.scanAllAsync();
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ type: "connected", ts: Date.now() })}\n\n`);
        sseClients.add(res);

        const ping = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(ping);
            sseClients.delete(res);
          }
        }, 25_000);
        ping.unref();

        req.on("close", () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

      if (method === "GET") {
        serveStatic(res, pathname);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : "Internal error",
      });
    }
  });

  let closed = false;

  function start(port = PORT): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        if (watcher) watcher.start();
        setImmediate(() => {
          if (closed) return;
          void indexer.scanAllAsync().catch((err) => {
            console.error("Initial scan failed:", err);
          });
        });
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, HOST);
    });
  }

  function close(): Promise<void> {
    closed = true;
    if (watcher) watcher.close();
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    const closeDbs = () => {
      try {
        userDb.close();
      } catch {
        // ignore
      }
      try {
        db.close();
      } catch {
        // ignore
      }
    };
    if (!server.listening) {
      closeDbs();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      server.close(() => {
        closeDbs();
        resolve();
      });
    });
  }

  return { server, db, userDb, indexer, start, close };
}

const isEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntry) {
  const app = createAppServer();
  await app.start(PORT);
  console.log(`Agent Sessions listening on http://${HOST}:${PORT}`);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
