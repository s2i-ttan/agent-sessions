import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionDb } from "../src/db.ts";
import { exportSessionMarkdown } from "../src/export.ts";
import { SessionIndexer } from "../src/indexer.ts";
import { createAppServer } from "../src/server.ts";
import { savedPiBranch, searchMessages } from "../src/pi-history.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function createFixtures(): { tmpHome: string; dbPath: string; cleanup: () => void } {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sessions-test-"));
  const dbPath = path.join(tmpHome, "index.db");

  // 1. Claude fixture (multi-line merged assistant message + ai-title + tool_result + sidechain ignored)
  const claudeDir = path.join(tmpHome, ".claude", "projects", "-Users-demo-Workspace-app1");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, "claude-1111.jsonl"),
    [
      JSON.stringify({ type: "mode", mode: "normal", sessionId: "claude-1111" }),
      JSON.stringify({
        type: "user",
        sessionId: "claude-1111",
        cwd: "/Users/demo/Workspace/app1",
        gitBranch: "main",
        timestamp: "2026-11-26T01:30:00.000Z",
        message: { role: "user", content: "如何在地图上显示城市" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-1111",
        timestamp: "2026-11-26T01:30:05.000Z",
        message: {
          id: "msg_merge_1",
          model: "claude-opus-5-5",
          role: "assistant",
          usage: { input_tokens: 10, output_tokens: 1 },
          content: [{ type: "thinking", thinking: "Check the map coordinates." }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-1111",
        timestamp: "2026-11-26T01:30:08.000Z",
        message: {
          id: "msg_merge_1",
          model: "claude-opus-5-5",
          role: "assistant",
          content: [
            { type: "text", text: "Add a marker at the city center." },
            { type: "tool_use", name: "Bash", input: { command: "curl -I https://example.com" } },
          ],
          usage: { input_tokens: 10, cache_creation_input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 2 },
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "claude-1111",
        timestamp: "2026-11-26T01:30:10.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", content: "HTTP/2 200" }],
        },
      }),
      JSON.stringify({
        type: "ai-title",
        sessionId: "claude-1111",
        aiTitle: "城市地图与地理定位",
      }),
      JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId: "claude-1111",
        timestamp: "2026-11-26T01:31:00.000Z",
        message: { role: "user", content: "Sidechain noise" },
      }),
      "{broken-json-line",
    ].join("\n"),
  );

  // 2. Codex fixture (skips developer/additional_tools, reads session_index.jsonl)
  const codexSessDir = path.join(tmpHome, ".codex", "sessions", "2026", "11", "05");
  fs.mkdirSync(codexSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".codex", "session_index.jsonl"),
    JSON.stringify({
      id: "11111111-2222-4333-8444-555555555555",
      thread_name: "Fix Kubernetes Helm Chart",
      updated_at: "2026-11-05T03:00:00Z",
    }) + "\n",
  );
  fs.writeFileSync(
    path.join(codexSessDir, "rollout-11111111-2222-4333-8444-555555555555.jsonl"),
    [
      JSON.stringify({
        timestamp: "2026-11-05T02:36:01.000Z",
        type: "session_meta",
        payload: {
          id: "11111111-2222-4333-8444-555555555555",
          cwd: "/Users/demo/Workspace/helm-charts",
          timestamp: "2026-11-05T02:36:01.000Z",
        },
      }),
      JSON.stringify({
        type: "turn_context", payload: { model: "first" },
      }),
      ...[10, 10].map(total_tokens => JSON.stringify({ type: "event_msg", payload: {
        type: "token_count", info: { total_token_usage: { total_tokens } },
      } })),
      JSON.stringify({ type: "turn_context", payload: { model: "second" } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "token_count", info: { total_token_usage: { total_tokens: 25 } },
      } }),
      JSON.stringify({
        timestamp: "2026-11-05T02:36:02.000Z",
        type: "response_item",
        payload: { type: "additional_tools", role: "developer", tools: [] },
      }),
      JSON.stringify({
        timestamp: "2026-11-05T02:36:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "HUGE SYSTEM PROMPT DO NOT INDEX" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-05T02:36:04.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "<environment_context>skip me</environment_context>" },
            { type: "input_text", text: "Please check values.yaml indentation." },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-05T02:36:08.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Fixed indentation on line 42." }],
        },
      }),
    ].join("\n"),
  );

  // 3. Pi fixture (skips system, reads user/assistant/toolResult/compaction)
  const piDir = path.join(tmpHome, ".pi", "agent", "sessions", "--Users-demo-Workspace-agentlens--");
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, "2026-11-09_pi-2222.jsonl"),
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "pi-2222",
        timestamp: "2026-11-09T05:27:55.000Z",
        cwd: "/Users/demo/Workspace/agentlens",
      }),
      JSON.stringify({
        type: "model_change",
        id: "p0", parentId: null,
        timestamp: "2026-11-09T05:27:56.000Z",
        modelId: "gpt-6.1-sol",
      }),
      JSON.stringify({
        type: "message",
        id: "p1", parentId: "p0",
        timestamp: "2026-11-09T05:28:00.000Z",
        message: { role: "system", toolsAdded: ["read"], content: [{ type: "text", text: "SYSTEM" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "p2", parentId: "p1",
        timestamp: "2026-11-09T05:29:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "分析下这个项目" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "p3", parentId: "p2",
        timestamp: "2026-11-09T05:29:10.000Z",
        message: {
          role: "assistant",
          model: "gpt-6.1-sol",
          usage: { totalTokens: 12, input: 10, cacheRead: 1, output: 1 },
          content: [
            { type: "thinking", thinking: "Inspecting repo" },
            { type: "text", text: "This project builds a dashboard." },
            { type: "toolCall", name: "read", arguments: { path: "package.json" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "p4", parentId: "p3",
        timestamp: "2026-11-09T05:29:12.000Z",
        message: {
          role: "toolResult",
          toolName: "read",
          content: [{ type: "text", text: "{\"name\":\"agentlens\"}" }],
        },
      }),
      JSON.stringify({
        type: "compaction",
        id: "p5", parentId: "p4",
        timestamp: "2026-11-09T05:35:00.000Z",
        summary: "## Goal\nRun AgentLens locally.",
      }),
    ].join("\n"),
  );

  // 4. Agy fixture (strips USER_REQUEST/ADDITIONAL_METADATA, reads history.jsonl)
  const agyConvId = "agy-3333";
  const agyLogsDir = path.join(
    tmpHome,
    ".gemini",
    "antigravity-cli",
    "brain",
    agyConvId,
    ".system_generated",
    "logs",
  );
  fs.mkdirSync(agyLogsDir, { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".gemini", "antigravity-cli", "history.jsonl"),
    JSON.stringify({
      display: "design session viewer",
      timestamp: 1796010000000,
      workspace: "/Users/demo/Workspace/agent-sessions",
      conversationId: agyConvId,
    }) + "\n",
  );
  fs.writeFileSync(
    path.join(agyLogsDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-11-30T03:29:38Z",
        content:
          "<USER_REQUEST>\nBuild unified timeline service\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime: now\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T03:29:45Z",
        model: "gemini-4-neon-high",
        input_tokens: 3, cache_read_tokens: 6, output_tokens: 2,
        thinking: "Design adapters first.",
        content: "Here is the SQLite + Node architecture.",
        tool_calls: [{ name: "run_command", args: { CommandLine: "node -v" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-11-30T03:29:50Z",
        content: "v26.0.0",
      }),
    ].join("\n"),
  );

  return {
    tmpHome,
    dbPath,
    cleanup: () => fs.rmSync(tmpHome, { recursive: true, force: true }),
  };
}

test("Pi recall follows one branch, respects edits and reads past the search index limit", () => {
  const large = "a".repeat(201000) + "目标";
  const records = [
    { type: "session", id: "s" },
    { type: "message", id: "a", parentId: null, message: { role: "user", content: "hidden" } },
    { type: "message", id: "b", parentId: "a", message: { role: "user", content: "abandoned" } },
    { type: "message", id: "c", parentId: "a", message: { role: "assistant", content: [
      { type: "thinking", thinking: "private" }, { type: "text", text: "hello" },
    ] } },
    { type: "message", id: "d", parentId: "c", message: { role: "toolResult", content: large } },
    { type: "message", id: "e", parentId: "d", message: { role: "user", content: "old" } },
    { type: "context_edit", id: "f", parentId: "e", targetId: "a", replacement: null },
    { type: "context_edit", id: "g", parentId: "f", targetId: "e", replacement: { content: "updated" } },
    { type: "compaction", id: "h", parentId: "g", summary: "short" },
  ];
  const branch = savedPiBranch(records, "s");
  assert.throws(() => savedPiBranch(records, "other"));
  assert.throws(() => savedPiBranch(records.slice(0, 1).concat(records.slice(-1)), "s"));
  for (const query of ["hidden", "abandoned", "private", "old"]) {
    assert.deepEqual(searchMessages(branch, { query }).matches, []);
  }
  assert.deepEqual(searchMessages(branch, { entryId: "b" }).matches, []);
  assert.equal(searchMessages(branch, { entryId: "e" }).matches[0].text, "updated");
  assert.equal(searchMessages(branch, { query: "HELLO" }).matches[0].entryId, "c");
  assert.deepEqual(searchMessages(branch, { query: ".*" }).matches, []);
  assert.deepEqual(searchMessages(branch, { entryId: "a" }).matches, []);
  const match = searchMessages(branch, { query: "目标" }).matches[0];
  assert.match(match.text, /目标$/);
  assert.equal(match.olderEntryId, "c");
  assert.equal(match.newerEntryId, "e");
  const page = searchMessages(branch, { entryId: "d" });
  assert.equal(page.nextOffset, 6000);
  assert.equal(searchMessages(branch, { entryId: "d", offset: 201000 }).matches[0].text, "目标");
  assert.throws(() => searchMessages(branch, { query: "  " }));
  assert.throws(() => searchMessages(branch, { entryId: "a", offset: -1 }));
});

test("adapters, indexer, search (English + CJK), export, HTTP, and MCP", async () => {
  const { tmpHome, dbPath, cleanup } = createFixtures();
  try {
    const db = new SessionDb(dbPath);
    try {
      const indexer = new SessionIndexer(db, tmpHome);

      const firstScan = indexer.scanAll();
      assert.equal(firstScan.scanned, 4);
      assert.equal(firstScan.indexed, 4);

      // Second scan should skip unchanged files.
      const secondScan = indexer.scanAll();
      assert.equal(secondScan.scanned, 4);
      assert.equal(secondScan.indexed, 0);

      const stats = db.getStats();
      assert.equal(stats.total, 4);
      assert.deepEqual(stats.byAgent, { claude: 1, codex: 1, pi: 1, agy: 1 });

      assert.deepEqual(stats.tokenUsage.map(r => [r.cwd, r.model, r.tokens]), [
        ["/Users/demo/Workspace/agent-sessions", "gemini-4-neon-high", 11],
        ["/Users/demo/Workspace/agentlens", "gpt-6.1-sol", 12],
        ["/Users/demo/Workspace/app1", "claude-opus-5-5", 22],
        ["/Users/demo/Workspace/helm-charts", "second", 15],
        ["/Users/demo/Workspace/helm-charts", "first", 10],
      ]);
      db.db.exec("UPDATE sessions SET tokens_by_model = NULL");
      assert.equal(indexer.scanAll().indexed, 4);
      assert.deepEqual(db.getStats().tokenUsage, stats.tokenUsage);

      // Claude merge & ai-title check
      const claudeDetail = indexer.getSessionDetail("claude:claude-1111");
      assert.ok(claudeDetail);
      assert.equal(claudeDetail.session.title, "城市地图与地理定位");
      assert.equal(claudeDetail.messages.length, 3); // user, merged assistant, tool
      assert.equal(claudeDetail.messages[1].thinking, "Check the map coordinates.");
      assert.equal(claudeDetail.messages[1].text, "Add a marker at the city center.");
      assert.equal(claudeDetail.messages[1].toolCalls?.[0]?.name, "Bash");

      // Codex check: developer prompt skipped, title from session_index.jsonl
      const codexDetail = indexer.getSessionDetail("codex:11111111-2222-4333-8444-555555555555");
      assert.ok(codexDetail);
      assert.equal(codexDetail.session.title, "Fix Kubernetes Helm Chart");
      assert.equal(codexDetail.messages.length, 2);
      assert.equal(codexDetail.messages[0].text, "Please check values.yaml indentation.");

      // English FTS search (and ensure skipped developer prompt is NOT indexed)
      const helmRes = db.querySessions({ q: "indentation" });
      assert.equal(helmRes.total, 1);
      assert.equal(helmRes.items[0].agent, "codex");

      const skippedRes = db.querySessions({ q: "HUGE SYSTEM PROMPT" });
      assert.equal(skippedRes.total, 0);

      // CJK substring search
      const cjkRes = db.querySessions({ q: "地理定位" });
      assert.equal(cjkRes.total, 1);
      assert.equal(cjkRes.items[0].id, "claude:claude-1111");

      const cjkPiRes = db.querySessions({ q: "分析下" });
      assert.equal(cjkPiRes.total, 1);
      assert.equal(cjkPiRes.items[0].agent, "pi");

      assert.equal(db.querySessions({ q: "定位 地图" }).total, 1);
      assert.equal(db.querySessions({ q: "地理定位 北京" }).total, 0);
      assert.equal(db.querySessions({ q: "mark 地图" }).total, 1);
      assert.equal(db.querySessions({ q: "marker _" }).total, 0);
      assert.equal(db.querySessions({ q: "kuber indent" }).total, 1);

      assert.equal(db.querySessions({ q: "at" }).total, 1);
      assert.equal(db.querySessions({ q: "at", agent: "codex" }).total, 1);

      const builds = db.querySessions({ q: "build", sort: "relevance" });
      assert.deepEqual(builds.items.map((s) => s.agent), ["agy", "pi"]);
      assert.equal(builds.total, 2);
      assert.ok(builds.items[1].matchSnippet?.includes("[[H]]build[[/H]]s"));
      assert.equal(db.querySessions({ q: "build", agent: "pi" }).total, 1);
      assert.deepEqual(db.querySessions({ q: "build", offset: 2 }), { items: [], total: 2 });

      // Agy check
      const agyDetail = indexer.getSessionDetail("agy:agy-3333");
      assert.ok(agyDetail);
      assert.equal(agyDetail.session.title, "Build unified timeline service");
      assert.equal(agyDetail.session.cwd, "/Users/demo/Workspace/agent-sessions");
      assert.equal(agyDetail.messages[0].text, "Build unified timeline service");

      // Same project name in two directories must remain two selectable projects.
      db.db.prepare("UPDATE sessions SET project_name = 'app1', cwd = '/other/app1' WHERE agent = 'agy'").run();
      assert.deepEqual(db.getStats().projects.filter(p => p.name === "app1").map(p => p.cwd),
        ["/Users/demo/Workspace/app1", "/other/app1"]);
      assert.equal(db.querySessions({ project: "/other/app1" }).total, 1);
      assert.equal(db.getStats().tokenUsage.find(r => r.cwd === "/other/app1")?.tokens, 11);

      // Markdown handoff export omits raw tool output
      const handoff = exportSessionMarkdown(agyDetail.session, agyDetail.messages, "handoff");
      assert.ok(handoff.includes("Build unified timeline service"));
      assert.ok(!handoff.includes("### Tool Output"));
    } finally {
      db.close();
    }

    // HTTP server integration check
    const app = createAppServer({ dbPath, homeDir: tmpHome, enableWatcher: false });
    try {
      await app.start(0);
      const addr = app.server.address();
      assert.ok(addr && typeof addr === "object");
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);

      const listRes = await fetch(`${baseUrl}/api/sessions?agent=pi`).then((r) => r.json());
      assert.equal(listRes.total, 1);
      assert.equal(listRes.items[0].id, "pi:pi-2222");

      const exportRes = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent("pi:pi-2222")}/export?mode=handoff`,
      );
      assert.equal(exportRes.status, 200);
      const exportText = await exportRes.text();
      assert.ok(exportText.includes("Compaction Summary"));
    } finally {
      await app.close();
    }

    // MCP stdio server check
    const mcpResponses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "src", "mcp.ts")], {
        env: {
          ...process.env,
          AGENT_SESSIONS_DB: dbPath,
          AGENT_SESSIONS_HOME: tmpHome,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const out: Array<Record<string, unknown>> = [];
      let buf = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`MCP test timed out. stderr: ${stderr}`));
      }, 5000);

      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) out.push(JSON.parse(line));
        }
        if (out.length >= 5) {
          child.stdin.end();
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`MCP exited with ${code}: ${stderr}`));
        else resolve(out);
      });

      const send = (obj: unknown) => child.stdin.write(JSON.stringify(obj) + "\n");
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_sessions", arguments: { query: "地理定位" } } });
      send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_session", arguments: { id: "codex:11111111-2222-4333-8444-555555555555" } } });
      send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "search_messages", arguments: { id: "pi:pi-2222", query: "agentlens" } } });
    });

    assert.equal(mcpResponses.length, 5);
    const toolsList = mcpResponses[1].result as { tools: Array<{ name: string }> };
    assert.deepEqual(
      toolsList.tools.map((t) => t.name),
      [
        "list_sessions",
        "search_sessions",
        "search_messages",
        "read_session",
        "find_prompts",
        "find_sessions_by_file",
        "get_project_context",
        "get_usage_summary",
      ],
    );
    const searchCall = mcpResponses[2].result as { content: Array<{ text: string }> };
    assert.ok(searchCall.content[0].text.includes("claude:claude-1111"));
    const readCall = mcpResponses[3].result as { content: Array<{ text: string }> };
    assert.ok(readCall.content[0].text.includes("Fix Kubernetes Helm Chart"));
    const recall = mcpResponses[4].result as { content: Array<{ text: string }> };
    const { matches } = JSON.parse(recall.content[0].text);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].entryId, "p4");
    assert.equal(matches[0].tool, "read");
  } finally {
    cleanup();
  }
});

test("daily prompts and top 20 ranking via DB and /api/prompts", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sessions-prompts-"));
  const dbPath = path.join(tmpHome, "index.db");
  const claudeDir = path.join(tmpHome, ".claude", "projects", "-Users-demo-Workspace-app1");
  fs.mkdirSync(claudeDir, { recursive: true });

  const makeClaudeSession = (id: string, prompts: Array<{ ts: string; text: string }>) => {
    const lines = prompts.map((p) =>
      JSON.stringify({
        type: "user",
        sessionId: id,
        cwd: "/Users/demo/Workspace/app1",
        timestamp: p.ts,
        message: { role: "user", content: p.text },
      }),
    );
    fs.writeFileSync(path.join(claudeDir, `${id}.jsonl`), lines.join("\n"));
  };

  makeClaudeSession("s1", [
    { ts: "2026-12-16T01:00:00.000Z", text: "  Review this PR  " },
    { ts: "2026-12-16T02:00:00.000Z", text: "帮我写个单元测试" },
    { ts: "2026-12-16T03:00:00.000Z", text: "<system-reminder>noise</system-reminder>review this pr" },
  ]);
  makeClaudeSession("s2", [
    { ts: "2026-12-17T01:00:00.000Z", text: "Review\nthis   PR" },
    { ts: "2026-12-17T02:00:00.000Z", text: "帮我写个单元测试" },
    { ts: "2026-12-17T03:00:00.000Z", text: "解释这段代码" },
  ]);

  const app = createAppServer({ dbPath, homeDir: tmpHome, enableWatcher: false });
  try {
    app.indexer.scanAll();
    await app.start(0);
    const addr = app.server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}`;

    const res = await fetch(`${base}/api/prompts?topLimit=20`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      total: number;
      top: Array<{ text: string; count: number; sessionCount: number }>;
      items: Array<{ text: string; sessionId: string; createdAt: number }>;
    };

    assert.equal(body.total, 6);
    assert.equal(body.top.length, 3);
    assert.equal(body.top[0].count, 3);
    assert.equal(body.top[0].sessionCount, 2);
    assert.equal(body.top[1].text, "帮我写个单元测试");
    assert.equal(body.top[1].count, 2);
    assert.equal(body.top[2].text, "解释这段代码");
    assert.equal(body.top[2].count, 1);

    // Daily list is ordered newest first
    assert.equal(body.items[0].text, "解释这段代码");
    assert.ok(body.items[0].createdAt >= body.items[1].createdAt);

    // Search matches across normalized whitespace/newlines
    const searchRes = await fetch(`${base}/api/prompts?q=${encodeURIComponent("review this pr")}`);
    const searchBody = (await searchRes.json()) as { total: number };
    assert.equal(searchBody.total, 3);

    // Deleting a session cleans up its prompts
    app.db.deleteBySourcePath(path.join(claudeDir, "s2.jsonl"));
    const afterDelete = app.db.queryPrompts();
    assert.equal(afterDelete.total, 3);
    assert.equal(afterDelete.top[0].count, 2);
  } finally {
    await app.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
