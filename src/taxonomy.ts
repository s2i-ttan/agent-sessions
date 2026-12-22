import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProjectSource, PromptKind, ToolEvent, ToolKind } from "./types.ts";

export const PARSER_VERSION = 2;

const MODEL_PREFIXES = [
  "system.ai.",
  "openai-codex/",
  "anthropic/",
  "google-vertex/",
  "google/",
];

const EFFORT_RE = /-(xhigh|high|medium|low|max|minimal)$/i;

export function normalizeModel(
  raw: string | null | undefined,
): { model: string; effort: string | null } {
  let s = (raw ?? "").trim();
  if (!s) return { model: "(unknown model)", effort: null };
  for (const prefix of MODEL_PREFIXES) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length);
      break;
    }
  }
  const effortMatch = s.match(EFFORT_RE);
  if (effortMatch) {
    const base = s.slice(0, -effortMatch[0].length);
    if (base) {
      return { model: base, effort: effortMatch[1].toLowerCase() };
    }
  }
  return { model: s || "(unknown model)", effort: null };
}

const TOOL_KIND_MAP = new Map<string, ToolKind>([
  ["bash", "shell"],
  ["Bash", "shell"],
  ["run_command", "shell"],
  ["shell", "shell"],
  ["exec_command", "shell"],
  ["codemode", "code"],
  ["REPL", "code"],
  ["read", "read"],
  ["Read", "read"],
  ["read_file", "read"],
  ["view_file", "read"],
  ["edit", "edit"],
  ["Edit", "edit"],
  ["edit_file", "edit"],
  ["MultiEdit", "edit"],
  ["NotebookEdit", "edit"],
  ["apply_patch", "edit"],
  ["replace_file_content", "edit"],
  ["write", "write"],
  ["Write", "write"],
  ["write_file", "write"],
  ["write_to_file", "write"],
  ["grep", "search"],
  ["Grep", "search"],
  ["find", "search"],
  ["Glob", "search"],
  ["ls", "search"],
  ["find_by_name", "search"],
  ["grep_search", "search"],
  ["list_dir", "search"],
  ["web_search", "web"],
  ["WebSearch", "web"],
  ["fetch_content", "web"],
  ["WebFetch", "web"],
  ["web_enable", "web"],
  ["search_web", "web"],
  ["call_mcp_tool", "mcp"],
  ["list_resources", "mcp"],
  ["read_resource", "mcp"],
  ["subagent", "subagent"],
  ["subagents_enable", "subagent"],
  ["contact_supervisor", "subagent"],
  ["invoke_subagent", "subagent"],
  ["manage_subagents", "subagent"],
  ["swarm", "subagent"],
  ["swarm_wait", "subagent"],
  ["Task", "subagent"],
  ["Agent", "subagent"],
  ["update_steps", "plan"],
  ["manage_task", "plan"],
  ["exit_plan_mode", "plan"],
  ["TodoWrite", "plan"],
  ["ask_user_question", "ask"],
  ["ask_question", "ask"],
]);

export function toolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  return TOOL_KIND_MAP.get(name) ?? "other";
}

function capTarget(s: string): string {
  return s.length > 260 ? s.slice(0, 260) : s;
}

export function extractToolTarget(
  name: string,
  kind: ToolKind,
  args?: string,
): string | undefined {
  if (kind === "mcp" && name.startsWith("mcp__")) {
    const server = name.slice("mcp__".length).split("__")[0];
    return server ? capTarget(server) : undefined;
  }
  if (!args) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;

  if (kind === "read" || kind === "edit" || kind === "write") {
    const rawPath =
      obj.file_path ?? obj.path ?? obj.Path ?? obj.TargetFile ?? obj.target_file;
    if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
    const trimmed = rawPath.trim();
    const clean = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
    return capTarget(clean);
  }

  if (kind === "shell") {
    const rawCmd = obj.command ?? obj.CommandLine ?? obj.cmd;
    if (typeof rawCmd !== "string" || !rawCmd.trim()) return undefined;
    let cmd = rawCmd.trim();
    // Strip repeated leading `cd ... &&` clauses and inline env assignments.
    for (let i = 0; i < 4; i++) {
      const cdMatch = cmd.match(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s&;]+)\s*&&\s*/);
      if (cdMatch) {
        cmd = cmd.slice(cdMatch[0].length).trimStart();
        continue;
      }
      const envMatch = cmd.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/);
      if (envMatch) {
        cmd = cmd.slice(envMatch[0].length).trimStart();
        continue;
      }
      break;
    }
    const first = cmd.split(/\s+/)[0]?.replace(/^["'(]+|["');]+$/g, "");
    return first ? capTarget(first) : undefined;
  }

  if (kind === "mcp" && name === "call_mcp_tool") {
    const server = obj.ServerName;
    return typeof server === "string" && server.trim()
      ? capTarget(server.trim())
      : undefined;
  }

  return undefined;
}

function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    w +=
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x3fffd)
        ? 2
        : 1;
  }
  return w;
}

function stripPromptWrappers(raw: string): string {
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, " ")
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/gi, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .trim();
}

export function classifyPrompt(
  rawText: string,
  isChildSession = false,
): { cleaned: string; normText: string; kind: PromptKind; tag: string | null } {
  const preCleaned = stripPromptWrappers(rawText || "");
  if (!preCleaned) {
    return { cleaned: "", normText: "", kind: "short", tag: null };
  }

  let kind: PromptKind = "substantive";
  let tag: string | null = null;
  let cleaned = preCleaned;

  const skillMatch = preCleaned.match(/<skill\s+name="([^"]+)"/i);
  const cmdTagMatch = preCleaned.match(/<command-name>(\/[^<\s]+)<\/command-name>/i);

  if (
    preCleaned.startsWith("[Request interrupted") ||
    preCleaned.includes("<turn_aborted>")
  ) {
    kind = "interrupt";
  } else if (cmdTagMatch) {
    kind = "command";
    tag = cmdTagMatch[1];
  } else if (
    preCleaned.length <= 80 &&
    /^\/[a-zA-Z0-9_-]+(?:\s|$)/.test(preCleaned)
  ) {
    kind = "command";
    tag = preCleaned.split(/\s+/)[0];
  } else if (skillMatch) {
    kind = "skill";
    tag = skillMatch[1];
    const withoutSkill = preCleaned
      .replace(/<skill\s+name="[^"]*"[^>]*>[\s\S]*?<\/skill>/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    cleaned = withoutSkill || `[skill:${tag}]`;
  } else if (
    preCleaned.startsWith("<bash-input>") ||
    preCleaned.startsWith("<bash-stdout>")
  ) {
    kind = "shell";
  } else if (
    /^(?:<task-notification>|<local-command-|inspect subagent updates above)/i.test(
      preCleaned,
    )
  ) {
    kind = "notification";
  } else if (
    isChildSession ||
    preCleaned.startsWith("Task:") ||
    preCleaned.startsWith("You are a ")
  ) {
    kind = "delegated";
  } else if (
    (/^\/[^\s]+$/.test(preCleaned) && !preCleaned.includes("\n")) ||
    /^(?:\[Image #\d+\]\s*|\/(?:var\/folders|tmp|private\/tmp)\/[^\s]+\s*)+$/i.test(preCleaned)
  ) {
    kind = "attachment";
  } else if (
    !preCleaned.includes("\n") &&
    displayWidth(preCleaned.replace(/\s+/g, "")) <= 6
  ) {
    kind = "short";
  }

  // shortcut: caps stored prompt text at 2000 chars (500 for grouping key), raise if long prompts need exact dedup
  if (cleaned.length > 2000) cleaned = cleaned.slice(0, 2000);
  const normBase = cleaned.replace(/\s+/g, " ").trim().toLowerCase();
  const normText = normBase.length > 500 ? normBase.slice(0, 500) : normBase;
  return { cleaned, normText, kind, tag };
}

export function hashPromptKey(
  kind: PromptKind,
  normText: string,
  tag: string | null,
): string | null {
  let input: string | null = null;
  if (kind === "skill" && tag) {
    input = `skill:${tag}|${normText}`;
  } else if (kind === "substantive" && normText.length >= 25) {
    input = normText;
  }
  if (!input) return null;
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

const SECRET_RULES: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED:private-key]",
  ],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED:api-key]"],
  [/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/g, "[REDACTED:github-token]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED:slack-token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:google-key]"],
  [
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    "[REDACTED:jwt]",
  ],
  [
    /(\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["']?)([^\s"'`]{8,})/gi,
    "$1[REDACTED:secret]",
  ],
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [re, replacement] of SECRET_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

// shortcut: in-memory stat cache bounded to 4096 entries; never invalidated while process runs
const dirMarkerCache = new Map<string, boolean>();

function existsCached(targetPath: string): boolean {
  const hit = dirMarkerCache.get(targetPath);
  if (hit !== undefined) return hit;
  let exists = false;
  try {
    fs.statSync(targetPath);
    exists = true;
  } catch {
    exists = false;
  }
  if (dirMarkerCache.size >= 4096) dirMarkerCache.clear();
  dirMarkerCache.set(targetPath, exists);
  return exists;
}

function findRepoRoot(dir: string, homeDir: string, includePkgJson: boolean): string | null {
  const normHome = path.resolve(homeDir);
  let cur = path.resolve(dir);
  for (let depth = 0; depth <= 4; depth++) {
    if (cur === normHome && depth > 0) break;
    if (
      existsCached(path.join(cur, ".git")) ||
      (includePkgJson && existsCached(path.join(cur, "package.json")))
    ) {
      return cur;
    }
    if (cur === normHome) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function inferFromTargets(
  baseDir: string | null,
  targets: readonly string[],
  homeDir: string,
): string | null {
  const workspaceRoot = path.resolve(homeDir, "Workspace");
  const baseResolved = baseDir ? path.resolve(baseDir) : null;
  const counts = new Map<string, number>();
  let totalAbs = 0;

  for (const raw of targets) {
    if (!raw || !path.isAbsolute(raw)) continue;
    totalAbs++;
    const resolved = path.resolve(raw);
    let candidate: string | null = null;

    if (baseResolved && resolved.startsWith(baseResolved + path.sep)) {
      const rel = resolved.slice(baseResolved.length + 1);
      const firstSeg = rel.split(path.sep)[0];
      if (firstSeg && !firstSeg.startsWith(".")) {
        candidate = path.join(baseResolved, firstSeg);
      }
    } else if (resolved.startsWith(workspaceRoot + path.sep)) {
      const rel = resolved.slice(workspaceRoot.length + 1);
      const firstSeg = rel.split(path.sep)[0];
      if (firstSeg && !firstSeg.startsWith(".")) {
        candidate = path.join(workspaceRoot, firstSeg);
      }
    } else if (!baseResolved) {
      candidate = findRepoRoot(path.dirname(resolved), homeDir, true);
    }

    if (candidate) {
      counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
    }
  }

  if (totalAbs === 0 || counts.size === 0) return null;
  let best: string | null = null;
  let bestCount = 0;
  for (const [dir, n] of counts) {
    if (n > bestCount) {
      best = dir;
      bestCount = n;
    }
  }
  if (!best) return null;
  if (baseResolved) {
    return bestCount >= 1 && bestCount / totalAbs >= 0.6 ? best : null;
  }
  return bestCount >= 2 || bestCount / totalAbs >= 0.6 ? best : null;
}

function isScratchPath(p: string): boolean {
  return (
    p === "/tmp" ||
    p.startsWith("/tmp/") ||
    p === "/private/tmp" ||
    p.startsWith("/private/tmp/") ||
    p.startsWith("/var/folders/") ||
    p.includes("scratchpad")
  );
}

export function resolveProjectRoot(
  cwd: string | null,
  toolTargets: readonly string[],
  firstUserText: string,
  homeDir: string,
): { projectRoot: string | null; projectSource: ProjectSource } {
  const normHome = path.resolve(homeDir);
  const workspaceRoot = path.join(normHome, "Workspace");

  if (!cwd) {
    const inferred = inferFromTargets(null, toolTargets, normHome);
    if (inferred) return { projectRoot: inferred, projectSource: "tools" };
    return { projectRoot: null, projectSource: "general" };
  }

  const resolvedCwd = path.resolve(cwd);
  if (resolvedCwd === normHome || resolvedCwd === workspaceRoot) {
    const fromTools = inferFromTargets(resolvedCwd, toolTargets, normHome);
    if (fromTools) return { projectRoot: fromTools, projectSource: "tools" };

    if (firstUserText) {
      const m = firstUserText.match(/(?:~\/Workspace\/|Workspace\/)([A-Za-z0-9._-]+)/);
      if (m) {
        const candidate = path.join(workspaceRoot, m[1]);
        if (existsCached(candidate)) {
          return { projectRoot: candidate, projectSource: "prompt" };
        }
      }
    }
    return { projectRoot: "(general)", projectSource: "general" };
  }

  if (isScratchPath(resolvedCwd) && !resolvedCwd.startsWith(workspaceRoot + path.sep)) {
    return { projectRoot: "(scratch)", projectSource: "scratch" };
  }

  const gitRoot = findRepoRoot(resolvedCwd, normHome, false);
  if (gitRoot) return { projectRoot: gitRoot, projectSource: "git" };
  return { projectRoot: resolvedCwd, projectSource: "cwd" };
}

export function computeDayKey(ts: number | null): string | null {
  if (ts === null || !Number.isFinite(ts)) return null;
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function computeProjectionRev(rawText: string, parserVersion = PARSER_VERSION): string {
  const hash = crypto.createHash("sha256").update(rawText).digest("hex").slice(0, 16);
  return `v${parserVersion}:${hash}`;
}

export function computeMaxErrorStreak(tools: readonly ToolEvent[]): number {
  let max = 0;
  let cur = 0;
  for (const t of tools) {
    if (t.status === "error") {
      cur++;
      if (cur > max) max = cur;
    } else if (t.status === "ok" || t.status === "interrupted") {
      cur = 0;
    }
  }
  return max;
}
