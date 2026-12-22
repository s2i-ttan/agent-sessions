import fs from "node:fs";
import path from "node:path";
import {
  classifyPrompt,
  computeMaxErrorStreak,
  hashPromptKey,
  resolveProjectRoot,
} from "../taxonomy.ts";
import type { ProjectSource, ToolEvent, UnifiedMessage } from "../types.ts";

export function cleanTitle(raw: string): string {
  if (!raw) return "";
  let s = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, " ")
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/gi, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/<\/?[a-zA-Z0-9_:-]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (s.length > 120) {
    s = s.slice(0, 119).trimEnd() + "…";
  }
  return s;
}

export function projectNameFromCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const trimmed = cwd.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const base = path.basename(trimmed);
  return base || trimmed;
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function safeTimestamp(val: unknown): number | null {
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return null;
    return val < 1e12 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && /^\d+(\.\d+)?$/.test(val.trim())) {
      return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function nonNegInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0
    ? Math.floor(val)
    : 0;
}

export function readJsonlWithStats(filePath: string): {
  records: unknown[];
  rawText: string;
  totalLines: number;
  badLines: number;
} {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return { records: [], rawText: "", totalLines: 0, badLines: 0 };
  }
  const records: unknown[] = [];
  const lines = rawText.split("\n");
  let totalLines = 0;
  let badLines = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    totalLines++;
    try {
      records.push(JSON.parse(line));
    } catch {
      badLines++;
    }
  }
  return { records, rawText, totalLines, badLines };
}

export function readJsonlLines(filePath: string): unknown[] {
  return readJsonlWithStats(filePath).records;
}

export function walkJsonlFiles(
  rootDir: string,
  options?: { skipDirs?: Set<string> },
): string[] {
  return walkJsonlFilesDetailed(rootDir, options).files;
}

export function walkJsonlFilesDetailed(
  rootDir: string,
  options?: { skipDirs?: Set<string> },
): { files: string[]; complete: boolean; dirExists: boolean; readErrors: number } {
  const files: string[] = [];
  const skipDirs = options?.skipDirs;
  if (!fs.existsSync(rootDir)) {
    return { files, complete: true, dirExists: false, readErrors: 0 };
  }
  let readErrors = 0;

  function visit(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      readErrors++;
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs?.has(entry.name)) continue;
        visit(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(fullPath);
      }
    }
  }

  visit(rootDir);
  return { files, complete: readErrors === 0, dirExists: true, readErrors };
}

export function makePreview(messages: UnifiedMessage[]): string {
  for (const m of messages) {
    if (m.role === "assistant" && m.text.trim()) {
      return cleanTextPreview(m.text);
    }
  }
  for (const m of messages) {
    if (m.role === "user" && m.text.trim()) {
      return cleanTextPreview(m.text);
    }
  }
  return "";
}

function cleanTextPreview(raw: string): string {
  const s = raw.replace(/\s+/g, " ").trim();
  return s.length > 200 ? s.slice(0, 199).trimEnd() + "…" : s;
}

export function buildSearchText(
  title: string,
  cwd: string | null,
  messages: UnifiedMessage[],
  maxBytes = 200_000,
): { text: string; truncated: boolean } {
  const parts: string[] = [];
  if (title) parts.push(title);
  if (cwd) parts.push(cwd);
  let totalLen = parts.join("\n").length;
  let truncated = false;

  for (const m of messages) {
    if (m.role === "tool") continue;
    const chunk = m.text.trim();
    if (chunk) {
      if (totalLen + chunk.length + 1 > maxBytes) {
        const remaining = maxBytes - totalLen;
        if (remaining > 100) {
          parts.push(chunk.slice(0, remaining));
        }
        truncated = true;
        break;
      }
      parts.push(chunk);
      totalLen += chunk.length + 1;
    }
    if (m.toolCalls?.length) {
      const names = m.toolCalls.map((t) => t.name).join(" ");
      if (totalLen + names.length + 1 <= maxBytes) {
        parts.push(names);
        totalLen += names.length + 1;
      } else {
        truncated = true;
      }
    }
  }
  return { text: parts.join("\n"), truncated };
}

export function deriveSessionFields(
  messages: readonly UnifiedMessage[],
  tools: readonly ToolEvent[],
  cwd: string | null,
  isChildSession: boolean,
  homeDir: string,
): {
  projectRoot: string | null;
  projectSource: ProjectSource;
  firstPromptKey: string | null;
  maxErrorStreak: number;
} {
  const firstUser = messages.find((m) => m.role === "user" && m.text.trim());
  const firstUserText = firstUser?.text ?? "";
  const toolTargets = tools
    .filter((t) => (t.kind === "read" || t.kind === "edit" || t.kind === "write") && t.target)
    .map((t) => t.target!);
  const { projectRoot, projectSource } = resolveProjectRoot(
    cwd,
    toolTargets,
    firstUserText,
    homeDir,
  );
  let firstPromptKey: string | null = null;
  if (!isChildSession && firstUserText) {
    const { normText, kind, tag } = classifyPrompt(firstUserText, false);
    firstPromptKey = hashPromptKey(kind, normText, tag);
  }
  return {
    projectRoot,
    projectSource,
    firstPromptKey,
    maxErrorStreak: computeMaxErrorStreak(tools),
  };
}
