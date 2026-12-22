import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionDb } from "../src/db.ts";
import { SessionIndexer } from "../src/indexer.ts";
import { createAppServer } from "../src/server.ts";
import { UserDb } from "../src/user-db.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function httpRaw(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk.toString("utf8"); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function buildRichFixtures() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sessions-feat-"));
  const dbPath = path.join(tmpHome, "index.db");
  const userDbPath = path.join(tmpHome, "user.db");
  const repoDir = path.join(tmpHome, "Workspace", "myrepo");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

  const fakeGh = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz";
  const fakeSk = "sk-" + "1234567890abcdefghijklmnop";

  // 1. Pi parent session with abandoned branch + context_edit delete/replace + cost
  const piDir = path.join(tmpHome, ".pi", "agent", "sessions", "--myrepo--");
  fs.mkdirSync(piDir, { recursive: true });
  const piParentPath = path.join(piDir, "parent.jsonl");
  fs.writeFileSync(
    piParentPath,
    [
      JSON.stringify({ type: "session", version: 3, id: "pi-parent", cwd: repoDir, timestamp: "2026-12-10T01:00:00Z" }),
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-10T01:00:01Z", message: { role: "user", content: "Compare gateway routing options across clusters carefully" } }),
      JSON.stringify({ type: "message", id: "e_dead", parentId: "e1", timestamp: "2026-12-10T01:00:02Z", message: { role: "assistant", usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 0.2 } }, content: [{ type: "text", text: "ABANDONED_SECRET_BRANCH" }] } }),
      JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-10T01:00:03Z", message: { role: "assistant", model: "openai-codex/gpt-6.1-sol-high", stopReason: "stop", usage: { input: 100, output: 50, cacheRead: 20, totalTokens: 170, cost: { total: 0.5 } }, content: [{ type: "text", text: `Updated route config. Token ${fakeGh}` }, { type: "toolCall", id: "tc1", name: "edit", arguments: { path: `${repoDir}/routes.yaml` } }] } }),
      JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-10T01:00:04Z", message: { role: "toolResult", toolCallId: "tc1", toolName: "edit", isError: false, content: [{ type: "text", text: "ok" }] } }),
      JSON.stringify({ type: "message", id: "e_del", parentId: "e3", timestamp: "2026-12-10T01:00:05Z", message: { role: "user", content: "DELETE_ME_PROMPT" } }),
      JSON.stringify({ type: "context_edit", id: "e_edit_del", parentId: "e_del", targetId: "e_del", replacement: null }),
      JSON.stringify({ type: "message", id: "e_repl", parentId: "e_edit_del", timestamp: "2026-12-10T01:00:06Z", message: { role: "user", content: "OLD_REPLACED_TEXT" } }),
      JSON.stringify({ type: "context_edit", id: "e_edit_repl", parentId: "e_repl", targetId: "e_repl", replacement: { content: "NEW_EDITED_TEXT <script>alert(1)</script> 地理定位查询" } }),
      JSON.stringify({ type: "message", id: "e4", parentId: "e_edit_repl", timestamp: "2026-12-10T01:00:07Z", message: { role: "assistant", model: "openai-codex/gpt-6.1-sol-high", usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.1 } }, content: [{ type: "toolCall", id: "tc2", name: "bash", arguments: { command: "kubectl get pods" } }] } }),
      JSON.stringify({ type: "message", id: "e5", parentId: "e4", timestamp: "2026-12-10T01:00:08Z", message: { role: "toolResult", toolCallId: "tc2", toolName: "bash", isError: true, content: [{ type: "text", text: "Exit code 1" }] } }),
      JSON.stringify({ type: "message", id: "e6", parentId: "e5", timestamp: "2026-12-10T01:00:09Z", message: { role: "user", content: "No reply turn question here" } }),
    ].join("\n"),
  );

  // 2. Pi child session pointing to parentSession
  fs.writeFileSync(
    path.join(piDir, "child.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "pi-child", parentSession: piParentPath, cwd: repoDir, timestamp: "2026-12-10T01:05:00Z" }),
      JSON.stringify({ type: "message", id: "c1", parentId: null, timestamp: "2026-12-10T01:05:01Z", message: { role: "user", content: "Task: verify child task" } }),
      JSON.stringify({ type: "message", id: "c2", parentId: "c1", timestamp: "2026-12-10T01:05:02Z", message: { role: "assistant", model: "gpt-6.1-sol", usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0.3 } }, content: [{ type: "text", text: "Child done." }] } }),
    ].join("\n"),
  );

  // 3. Pi broken-chain session (must NOT expose abandoned branch text)
  fs.writeFileSync(
    path.join(piDir, "broken.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "pi-broken", cwd: repoDir, timestamp: "2026-12-10T01:06:00Z" }),
      JSON.stringify({ type: "message", id: "b1", parentId: "missing-parent", timestamp: "2026-12-10T01:06:01Z", message: { role: "user", content: "LEAKED_BROKEN_HISTORY" } }),
    ].join("\n"),
  );

  // 4. Claude session matching Arena prompt + cost-state + compact_boundary + tool error + skill
  const claudeDir = path.join(tmpHome, ".claude", "projects", "-myrepo");
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeFile = path.join(claudeDir, "claude-arena.jsonl");
  fs.writeFileSync(
    claudeFile,
    [
      JSON.stringify({ type: "user", sessionId: "claude-arena", cwd: repoDir, version: "2.1.5", timestamp: "2026-12-11T02:00:00Z", message: { role: "user", content: "Compare gateway routing options across clusters carefully" } }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-arena",
        timestamp: "2026-12-11T02:00:05Z",
        message: {
          id: "cm1",
          model: "claude-opus-5-5",
          stop_reason: "end_turn",
          usage: { input_tokens: 50, output_tokens: 40, cache_read_input_tokens: 100, output_tokens_details: { thinking_tokens: 12 } },
          content: [
            { type: "text", text: `Use Cilium HTTPRoute. Key=${fakeSk}. Next step: run dry-run.` },
            { type: "tool_use", id: "tu1", name: "Bash", input: { command: "kubectl apply --dry-run=client" } },
            { type: "tool_use", id: "tu2", name: "Edit", input: { file_path: `${repoDir}/routes.yaml` } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "claude-arena",
        timestamp: "2026-12-11T02:00:08Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu1", is_error: true, content: "Exit code 2\nforbidden" },
            { type: "tool_result", tool_use_id: "tu2", is_error: false, content: "edited" },
          ],
        },
      }),
      JSON.stringify({ type: "system", subtype: "compact_boundary", sessionId: "claude-arena", timestamp: "2026-12-11T02:00:10Z" }),
      JSON.stringify({
        type: "user",
        sessionId: "claude-arena",
        timestamp: "2026-12-11T02:00:12Z",
        message: { role: "user", content: '<skill name="ingress-to-gateway-api">LONG BODY</skill> convert ingress' },
      }),
      JSON.stringify({
        type: "cost-state",
        sessionId: "claude-arena",
        timestamp: "2026-12-11T02:00:15Z",
        totalCostUSD: 1.75,
        totalAPIDuration: 4200,
        totalToolDuration: 1800,
        totalLinesAdded: 45,
        totalLinesRemoved: 12,
      }),
    ].join("\n"),
  );

  // 5. Agy session WITHOUT history.jsonl cwd -> infers projectRoot from tool paths + GENERIC error
  const agyLogs = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", "agy-infer", ".system_generated", "logs");
  fs.mkdirSync(agyLogs, { recursive: true });
  fs.writeFileSync(
    path.join(agyLogs, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-12T03:00:00Z",
        content: `<USER_REQUEST>\nDebug 中文检索性能优化方案 ${fakeGh}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T03:00:05Z",
        model: "gemini-4-neon-xhigh",
        status: "DONE",
        input_tokens: 30,
        output_tokens: 20,
        cache_read_tokens: 10,
        content: "Checking repo files now.",
        tool_calls: [
          { name: "read_file", args: { Path: `${repoDir}/routes.yaml` } },
          { name: "read_file", args: { Path: `${repoDir}/src/index.ts` } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "ERROR", created_at: "2026-12-12T03:00:06Z", content: "ENOENT" }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", created_at: "2026-12-12T03:00:07Z", content: "ok" }),
    ].join("\n"),
  );

  // 6. Codex session with call_id pairing and non-zero exit code
  const codexDir = path.join(tmpHome, ".codex", "sessions", "2026", "12", "12");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, "rollout-11111111-1111-1111-1111-111111111111.jsonl"),
    [
      JSON.stringify({ type: "session_meta", timestamp: "2026-12-12T04:00:00Z", payload: { id: "codex-pair", cwd: repoDir, cli_version: "0.42.0" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5-codex" } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-12T04:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests and fix failures" }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-12T04:00:02Z", payload: { type: "function_call", call_id: "call_1", name: "shell", arguments: JSON.stringify({ command: "npm test" }) } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-12-12T04:00:03Z", payload: { type: "function_call_output", call_id: "call_1", output: "Exit code: 1\nAssertion failed" } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-12-12T04:00:04Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 25, reasoning_output_tokens: 5, total_tokens: 170 } } } }),
    ].join("\n"),
  );

  return {
    tmpHome,
    dbPath,
    userDbPath,
    repoDir,
    piParentPath,
    claudeFile,
    fakeGh,
    fakeSk,
    cleanup: () => fs.rmSync(tmpHome, { recursive: true, force: true }),
  };
}

test("M1-M5 security, branch isolation, folding, analytics, trigram, turn rev, user.db, handoff v2, and 8 MCP tools", async () => {
  const fx = buildRichFixtures();
  const app = createAppServer({
    dbPath: fx.dbPath,
    userDbPath: fx.userDbPath,
    homeDir: fx.tmpHome,
    enableWatcher: false,
  });
  try {
    await app.start(0);
    app.indexer.scanAll();
    const addr = app.server.address();
    assert.ok(addr && typeof addr !== "string");
    const port = addr.port;
    const base = `http://127.0.0.1:${port}`;

    // 1. Security: Host & Origin checks + Cache-Control: no-store
    const badHost = await httpRaw(port, "GET", "/api/stats", { Host: "evil.test:4789" });
    assert.equal(badHost.status, 403);
    const badOrigin = await httpRaw(port, "POST", "/api/rescan", {
      Host: `127.0.0.1:${port}`,
      Origin: "https://evil.example",
    });
    assert.equal(badOrigin.status, 403);
    const statsResp = await fetch(`${base}/api/stats`);
    assert.equal(statsResp.headers.get("cache-control"), "no-store");

    // 2. Pi branch isolation & full-file usage accounting
    assert.equal(app.db.querySessions({ q: "ABANDONED_SECRET_BRANCH" }).total, 0);
    assert.equal(app.db.querySessions({ q: "DELETE_ME_PROMPT" }).total, 0);
    assert.equal(app.db.querySessions({ q: "OLD_REPLACED_TEXT" }).total, 0);
    assert.equal(app.db.querySessions({ q: "LEAKED_BROKEN_HISTORY" }).total, 0);
    const piParent = app.indexer.getSessionDetail("pi:pi-parent");
    assert.ok(piParent);
    assert.ok(Math.abs((piParent.metrics?.costUsd ?? 0) - 0.8) < 1e-9); // 0.2 (abandoned) + 0.5 + 0.1
    assert.equal(piParent.children.length, 1);
    assert.equal(piParent.children[0].id, "pi:pi-child");

    // 3. Pi child session folding (default hidden, shown with includeChildren=true)
    const topRes = await fetch(`${base}/api/sessions?agent=pi`).then((r) => r.json());
    assert.equal(topRes.items.some((s: { id: string }) => s.id === "pi:pi-child"), false);
    const parentItem = topRes.items.find((s: { id: string }) => s.id === "pi:pi-parent");
    assert.equal(parentItem.childCount, 1);
    assert.ok(Math.abs((parentItem.childrenCostUsd ?? 0) - 0.3) < 1e-6);
    const allPiRes = await fetch(`${base}/api/sessions?agent=pi&includeChildren=true`).then((r) => r.json());
    assert.equal(allPiRes.items.some((s: { id: string }) => s.id === "pi:pi-child"), true);

    // 4. Claude cost-state, compact_boundary, and tool_result.is_error
    const claudeDetail = app.indexer.getSessionDetail("claude:claude-arena");
    assert.ok(claudeDetail);
    assert.equal(claudeDetail.session.reportedCostUsd, 1.75);
    assert.equal(claudeDetail.session.apiDurationMs, 4200);
    assert.equal(claudeDetail.session.linesAdded, 45);
    assert.equal(claudeDetail.session.linesRemoved, 12);
    assert.equal(claudeDetail.session.compactionCount, 1);
    assert.equal(claudeDetail.metrics?.toolErrors, 1);
    assert.equal(claudeDetail.metrics?.reasoning, 12);

    // 5. Agy inferred projectRoot & GENERIC error status
    const agyDetail = app.indexer.getSessionDetail("agy:agy-infer");
    assert.ok(agyDetail);
    assert.equal(agyDetail.session.projectRoot, fx.repoDir);
    assert.equal(agyDetail.session.projectSource, "tools");
    assert.equal(agyDetail.metrics?.toolErrors, 1);

    // 6. Codex call_id pairing & exit_code error
    const codexDetail = app.indexer.getSessionDetail("codex:codex-pair");
    assert.ok(codexDetail);
    assert.equal(codexDetail.metrics?.toolErrors, 1);
    assert.equal(codexDetail.session.agentVersion, "0.42.0");

    // 7. Chinese trigram search (>=3 chars) + 1-2 char LIKE fallback + XSS-safe snippet
    const triRes = await fetch(`${base}/api/sessions?q=${encodeURIComponent("地理定位")}`).then((r) => r.json());
    assert.equal(triRes.total, 1);
    assert.ok(triRes.items[0].matchSnippet.includes("[[H]]地理定位[[/H]]"));
    assert.ok(!triRes.items[0].matchSnippet.includes("<mark>"));
    const shortCjk = await fetch(`${base}/api/sessions?q=${encodeURIComponent("定位")}`).then((r) => r.json());
    assert.equal(shortCjk.total, 1);

    // 8. Turn locator & 409 stale_rev check + tools_only / no_reply
    const t0 = await fetch(`${base}/api/sessions/${encodeURIComponent("pi:pi-parent")}/turns/0`).then((r) => r.json());
    assert.equal(t0.replyState, "text_observed");
    assert.equal(t0.previousSeq, null);
    assert.equal(t0.nextSeq, 1);
    const t1 = await fetch(`${base}/api/sessions/${encodeURIComponent("pi:pi-parent")}/turns/1`).then((r) => r.json());
    assert.equal(t1.replyState, "tools_only");
    assert.equal(t1.toolCallCount, 1);
    const t2 = await fetch(`${base}/api/sessions/${encodeURIComponent("pi:pi-parent")}/turns/2`).then((r) => r.json());
    assert.equal(t2.replyState, "no_reply");

    const staleCheck = await fetch(`${base}/api/sessions/${encodeURIComponent("pi:pi-parent")}/turns/0?rev=v2:0000000000000000`);
    assert.equal(staleCheck.status, 409);
    const staleBody = await staleCheck.json();
    assert.equal(staleBody.error, "stale_rev");
    assert.equal(staleBody.currentRev, t0.ref.rev);

    // 9. Analytics endpoints
    const routes = await fetch(`${base}/api/routes`).then((r) => r.json());
    assert.ok(routes.indexedTotal >= 4);
    assert.ok(routes.lines.length >= 4);

    const overview = await fetch(`${base}/api/analytics/overview`).then((r) => r.json());
    assert.equal(overview.reportedCostUsd, 2.85); // 0.8 + 0.3 + 1.75
    assert.equal(overview.linesAdded, 45);
    assert.ok(overview.toolErrors >= 4);

    const daily = await fetch(`${base}/api/analytics/daily`).then((r) => r.json());
    assert.ok(daily.series.length >= 1);
    const heatmap = await fetch(`${base}/api/analytics/heatmap`).then((r) => r.json());
    assert.equal(heatmap.weekHour.length, 7);
    assert.equal(heatmap.weekHour[0].length, 24);
    const models = await fetch(`${base}/api/analytics/models`).then((r) => r.json());
    assert.ok(models.models.length >= 3);
    const tools = await fetch(`${base}/api/analytics/tools`).then((r) => r.json());
    assert.ok(tools.topFailingTargets.length >= 1);
    const friction = await fetch(`${base}/api/analytics/friction`).then((r) => r.json());
    assert.equal(friction.heuristic, true);
    assert.ok(friction.items.length >= 1);
    const arena = await fetch(`${base}/api/analytics/arena`).then((r) => r.json());
    assert.equal(arena.groups.length, 1);
    assert.equal(arena.groups[0].modelCount, 2);
    const arenaDetail = await fetch(`${base}/api/analytics/arena/${encodeURIComponent(arena.groups[0].key)}`).then((r) => r.json());
    assert.equal(arenaDetail.sessions.length, 2);
    assert.ok(arenaDetail.sessions.some((s: { lastReply: string }) => s.lastReply.includes("Cilium HTTPRoute")));
    const files = await fetch(`${base}/api/files?path=${encodeURIComponent(`${fx.repoDir}/routes.yaml`)}`).then((r) => r.json());
    assert.equal(files.sessions.length, 3);
    const skills = await fetch(`${base}/api/prompts/skills`).then((r) => r.json());
    assert.equal(skills.items[0].tag, "ingress-to-gateway-api");
    const healthData = await fetch(`${base}/api/health/data`).then((r) => r.json());
    assert.equal(healthData.parserVersion, 2);

    // 10. Annotations & Templates CRUD + user.db survival after index.db rebuild
    const annPut = await fetch(`${base}/api/sessions/${encodeURIComponent("claude:claude-arena")}/annotation`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ starred: true, tags: ["gateway", "bench"], note: "Best answer", arenaWinner: true }),
    }).then((r) => r.json());
    assert.equal(annPut.starred, true);

    const tpl = await fetch(`${base}/api/templates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Route audit", body: "Check all HTTPRoutes" }),
    }).then((r) => r.json());
    assert.ok(tpl.id);
    const tplPatched = await fetch(`${base}/api/templates/${encodeURIComponent(tpl.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incrementUse: true }),
    }).then((r) => r.json());
    assert.equal(tplPatched.useCount, 1);

    const starredList = await fetch(`${base}/api/sessions?starred=true`).then((r) => r.json());
    assert.equal(starredList.total, 1);
    assert.equal(starredList.items[0].id, "claude:claude-arena");

    // 11. Smart Handoff v2 export + secret redaction (default true, opt-out false)
    const handoffRedacted = await fetch(`${base}/api/sessions/${encodeURIComponent("claude:claude-arena")}/export?mode=handoff`).then((r) => r.text());
    assert.ok(handoffRedacted.includes("## Session Snapshot"));
    assert.ok(handoffRedacted.includes("## Modified Files"));
    assert.ok(handoffRedacted.includes("## Key Commands"));
    assert.ok(handoffRedacted.includes("## Final Conclusion"));
    assert.ok(handoffRedacted.includes("## Open Threads"));
    assert.ok(handoffRedacted.includes("Best answer"));
    assert.ok(!handoffRedacted.includes(fx.fakeSk));
    assert.ok(handoffRedacted.includes("[REDACTED:api-key]"));

    const handoffRaw = await fetch(`${base}/api/sessions/${encodeURIComponent("claude:claude-arena")}/export?mode=handoff&redact=false`).then((r) => r.text());
    assert.ok(handoffRaw.includes(fx.fakeSk));

    // 12. Rebuild index.db from scratch -> user.db data must survive
    await app.close();
    fs.rmSync(fx.dbPath, { force: true });
    fs.rmSync(fx.dbPath + "-wal", { force: true });
    fs.rmSync(fx.dbPath + "-shm", { force: true });

    const db2 = new SessionDb(fx.dbPath);
    const userDb2 = new UserDb(fx.userDbPath);
    try {
      const idx2 = new SessionIndexer(db2, fx.tmpHome, userDb2);
      idx2.scanAll();
      assert.equal(userDb2.getAnnotation("claude:claude-arena")?.note, "Best answer");
      assert.equal(userDb2.listTemplates().length, 1);
      assert.equal(userDb2.listTemplates()[0].title, "Route audit");
    } finally {
      userDb2.close();
      db2.close();
    }

    // 13. MCP stdio integration test for all 8 tools
    const mcpCalls = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_messages", arguments: { id: "claude:claude-arena", query: "Cilium" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_messages", arguments: { id: "agy:agy-infer", query: "中文检索" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read_session", arguments: { id: "pi:pi-parent", turn: { seq: 0, rev: "v2:badrev" } } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "find_prompts", arguments: { query: "gateway routing" } } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "find_sessions_by_file", arguments: { path: `${fx.repoDir}/routes.yaml` } } },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "get_project_context", arguments: { project: "myrepo", days: 3650 } } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_usage_summary", arguments: {} } },
    ];

    const responses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "src", "mcp.ts")], {
        env: {
          ...process.env,
          AGENT_SESSIONS_DB: fx.dbPath,
          AGENT_SESSIONS_USER_DB: fx.userDbPath,
          AGENT_SESSIONS_HOME: fx.tmpHome,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Array<Record<string, unknown>> = [];
      let buf = "";
      let stderr = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timeout: ${stderr}`)); }, 6000);
      child.stderr.on("data", (d) => { stderr += d.toString(); });
      child.stdout.on("data", (d) => {
        buf += d.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) out.push(JSON.parse(l));
        if (out.length >= mcpCalls.length) child.stdin.end();
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`exit ${code}: ${stderr}`));
        else resolve(out);
      });
      for (const req of mcpCalls) child.stdin.write(JSON.stringify(req) + "\n");
    });

    const toolList = (responses[1].result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.equal(toolList.length, 8);

    // Claude search_messages redacts sk- secret
    const claudeMsg = (responses[2].result as { content: Array<{ text: string }> }).content[0].text;
    assert.ok(claudeMsg.includes("Cilium"));
    assert.ok(!claudeMsg.includes(fx.fakeSk));
    assert.ok(claudeMsg.includes("[REDACTED:api-key]"));

    // Agy search_messages works & redacts ghp_ secret
    const agyMsg = (responses[3].result as { content: Array<{ text: string }> }).content[0].text;
    assert.ok(agyMsg.includes("中文检索"));
    assert.ok(!agyMsg.includes(fx.fakeGh));

    // read_session with stale rev returns isError: true + currentRev
    const staleMcp = responses[4].result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(staleMcp.isError, true);
    assert.ok(staleMcp.content[0].text.includes("stale_rev"));
    assert.ok(staleMcp.content[0].text.includes(t0.ref.rev));

    // find_prompts returns TurnRef
    const fp = JSON.parse((responses[5].result as { content: Array<{ text: string }> }).content[0].text);
    assert.ok(fp.total >= 2);
    assert.ok(fp.prompts[0].turnRef.rev.startsWith("v2:"));

    // find_sessions_by_file returns all 3 touching sessions
    const fsbf = JSON.parse((responses[6].result as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(fsbf.sessions.length, 3);

    // get_project_context bundles starred session & modified files
    const ctx = JSON.parse((responses[7].result as { content: Array<{ text: string }> }).content[0].text);
    assert.ok(ctx.recentSessions.length >= 4);
    assert.ok(ctx.topModifiedFiles.length >= 1);
    assert.equal(ctx.starredOrNotedSessions[0].id, "claude:claude-arena");

    // get_usage_summary returns cost & coverage
    const sum = JSON.parse((responses[8].result as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(sum.overview.reportedCostUsd, 2.85);
    assert.ok(sum.models.length >= 3);
  } finally {
    await app.close().catch(() => {});
    fx.cleanup();
  }
});
