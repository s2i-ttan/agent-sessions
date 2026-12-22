import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyPrompt,
  extractToolTarget,
  hashPromptKey,
  normalizeModel,
  redactSecrets,
  resolveProjectRoot,
  toolKind,
} from "../src/taxonomy.ts";

test("normalizeModel strips provider prefixes and splits effort suffix", () => {
  assert.deepEqual(normalizeModel("system.ai.gemini-4-neon-xhigh"), {
    model: "gemini-4-neon",
    effort: "xhigh",
  });
  assert.deepEqual(normalizeModel("openai-codex/gpt-6.1-sol-high"), {
    model: "gpt-6.1-sol",
    effort: "high",
  });
  assert.deepEqual(normalizeModel("anthropic/claude-opus-5-5-medium"), {
    model: "claude-opus-5-5",
    effort: "medium",
  });
  assert.deepEqual(normalizeModel("google-vertex/gemini-2.5-pro"), {
    model: "gemini-2.5-pro",
    effort: null,
  });
  assert.deepEqual(normalizeModel(""), {
    model: "(unknown model)",
    effort: null,
  });
  assert.deepEqual(normalizeModel(null), {
    model: "(unknown model)",
    effort: null,
  });
});

test("toolKind classifies known tools across agents and MCP prefix", () => {
  assert.equal(toolKind("run_command"), "shell");
  assert.equal(toolKind("Bash"), "shell");
  assert.equal(toolKind("codemode"), "code");
  assert.equal(toolKind("read_file"), "read");
  assert.equal(toolKind("Edit"), "edit");
  assert.equal(toolKind("write_to_file"), "write");
  assert.equal(toolKind("grep_search"), "search");
  assert.equal(toolKind("WebFetch"), "web");
  assert.equal(toolKind("mcp__k8s__query_k8s_inventory"), "mcp");
  assert.equal(toolKind("call_mcp_tool"), "mcp");
  assert.equal(toolKind("invoke_subagent"), "subagent");
  assert.equal(toolKind("manage_task"), "plan");
  assert.equal(toolKind("ask_user_question"), "ask");
  assert.equal(toolKind("custom_unknown_xyz"), "other");
});

test("extractToolTarget parses file paths, shell heads, and MCP servers", () => {
  assert.equal(
    extractToolTarget("read_file", "read", JSON.stringify({ Path: "/a/b/c.ts/" })),
    "/a/b/c.ts",
  );
  assert.equal(
    extractToolTarget(
      "run_command",
      "shell",
      JSON.stringify({ CommandLine: "cd /tmp/app && NODE_ENV=test npm test" }),
    ),
    "npm",
  );
  assert.equal(
    extractToolTarget("mcp__jira__search", "mcp", "{}"),
    "jira",
  );
  assert.equal(
    extractToolTarget("call_mcp_tool", "mcp", JSON.stringify({ ServerName: "k8s" })),
    "k8s",
  );
  assert.equal(extractToolTarget("read_file", "read", "{invalid-json"), undefined);
});

test("classifyPrompt covers all 9 categories and strips skill expansion bodies", () => {
  assert.equal(classifyPrompt("[Request interrupted by user]").kind, "interrupt");
  assert.equal(classifyPrompt("<turn_aborted>stop</turn_aborted>").kind, "interrupt");

  const cmdTag = classifyPrompt("<command-name>/compact</command-name> now");
  assert.equal(cmdTag.kind, "command");
  assert.equal(cmdTag.tag, "/compact");

  const slash = classifyPrompt("/help");
  assert.equal(slash.kind, "command");
  assert.equal(slash.tag, "/help");

  const skill = classifyPrompt(
    '<skill name="ponytail">HUGE EXPANSION BODY</skill> fix this bug',
  );
  assert.equal(skill.kind, "skill");
  assert.equal(skill.tag, "ponytail");
  assert.equal(skill.cleaned, "fix this bug");
  assert.ok(!skill.cleaned.includes("HUGE EXPANSION BODY"));

  const skillOnly = classifyPrompt('<skill name="rex">ONLY BODY</skill>');
  assert.equal(skillOnly.kind, "skill");
  assert.equal(skillOnly.cleaned, "[skill:rex]");

  assert.equal(classifyPrompt("<bash-input>ls -la</bash-input>").kind, "shell");
  assert.equal(
    classifyPrompt("<task-notification>done</task-notification>").kind,
    "notification",
  );
  assert.equal(classifyPrompt("do the child work", true).kind, "delegated");
  assert.equal(classifyPrompt("You are a reviewer").kind, "delegated");
  assert.equal(classifyPrompt("/var/folders/ab/cd/screenshot.png").kind, "attachment");

  assert.equal(classifyPrompt("继续").kind, "short");
  assert.equal(classifyPrompt("ok").kind, "short");
  assert.equal(classifyPrompt("改").kind, "short");
  assert.equal(classifyPrompt("解释这段代码").kind, "substantive");
  assert.equal(
    classifyPrompt("Refactor the SQLite indexing pipeline for async scans").kind,
    "substantive",
  );
});

test("hashPromptKey groups skills and long substantive prompts only", () => {
  const s1 = hashPromptKey("skill", "fix bug", "ponytail");
  const s2 = hashPromptKey("skill", "fix bug", "ponytail");
  assert.ok(s1 && s1.length === 16 && s1 === s2);
  assert.equal(hashPromptKey("short", "ok", null), null);
  assert.equal(hashPromptKey("substantive", "too short", null), null);
  const longKey = hashPromptKey(
    "substantive",
    "please build a complete migration guide for gateway api",
    null,
  );
  assert.ok(longKey && longKey.length === 16);
});

test("redactSecrets redacts all credential types", () => {
  const fakeSk = "sk-" + "AbCdEfGhIjKlMnOpQrSt1234";
  const fakeGh = "ghp_" + "1234567890abcdefghij123456";
  const fakeSlack = "xoxb-" + "1234567890-abcdef";
  const fakeAws = "AKIA1234567890ABCDEF";
  const fakeGoogle = "AIza" + "SyA1234567890abcdefghijklmnopqrstuv";
  const fakeJwt = [
    Buffer.from('{"alg":"HS256"}').toString("base64url"),
    Buffer.from('{"sub":"test-user"}').toString("base64url"),
    "fake-signature",
  ].join(".");
  const fakePem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
  const sample = [
    fakeSk,
    fakeGh,
    fakeSlack,
    fakeAws,
    fakeGoogle,
    fakeJwt,
    fakePem,
    "password=supersecretvalue",
    "api_key: 'anothersecretkey'",
  ].join("\n");

  const redacted = redactSecrets(sample);
  for (const secret of [fakeSk, fakeGh, fakeSlack, fakeAws, fakeGoogle, fakeJwt, "MIIEowIBAAKCAQEA", "supersecretvalue", "anothersecretkey"]) {
    assert.ok(!redacted.includes(secret), `Secret leaked: ${secret}`);
  }
  assert.ok(redacted.includes("[REDACTED:api-key]"));
  assert.ok(redacted.includes("[REDACTED:github-token]"));
  assert.ok(redacted.includes("[REDACTED:slack-token]"));
  assert.ok(redacted.includes("[REDACTED:aws-key]"));
  assert.ok(redacted.includes("[REDACTED:google-key]"));
  assert.ok(redacted.includes("[REDACTED:jwt]"));
  assert.ok(redacted.includes("[REDACTED:private-key]"));
  assert.ok(redacted.includes("[REDACTED:secret]"));
});

test("resolveProjectRoot handles scratch, general, git root, and tool inference", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sessions-proj-"));
  try {
    const repo = path.join(tmpHome, "Workspace", "demo-repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src", "sub"), { recursive: true });

    assert.deepEqual(resolveProjectRoot("/tmp/work", [], "", tmpHome), {
      projectRoot: "(scratch)",
      projectSource: "scratch",
    });
    assert.deepEqual(resolveProjectRoot(tmpHome, [], "", tmpHome), {
      projectRoot: "(general)",
      projectSource: "general",
    });
    assert.deepEqual(
      resolveProjectRoot(path.join(repo, "src", "sub"), [], "", tmpHome),
      { projectRoot: repo, projectSource: "git" },
    );
    assert.deepEqual(
      resolveProjectRoot(
        null,
        [path.join(repo, "src", "a.ts"), path.join(repo, "src", "b.ts")],
        "",
        tmpHome,
      ),
      { projectRoot: repo, projectSource: "tools" },
    );
    assert.deepEqual(
      resolveProjectRoot(
        path.join(tmpHome, "Workspace"),
        [],
        "check ~/Workspace/demo-repo tests",
        tmpHome,
      ),
      { projectRoot: repo, projectSource: "prompt" },
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
