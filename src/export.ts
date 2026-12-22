import { classifyPrompt, extractToolTarget, redactSecrets, toolKind } from "./taxonomy.ts";
import type {
  SessionAnnotation,
  SessionMeta,
  SessionMetrics,
  ToolEvent,
  TurnDetail,
  UnifiedMessage,
} from "./types.ts";

export type ExportContext = {
  tools?: ToolEvent[];
  metrics?: SessionMetrics | null;
  annotation?: SessionAnnotation | null;
  redact?: boolean;
};

function formatIso(ts: number): string {
  return new Date(ts).toISOString();
}

function truncateBlock(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + "\n... [truncated]";
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function extractShellSnippet(args?: string): string | null {
  if (!args) return null;
  try {
    const obj = JSON.parse(args) as Record<string, unknown>;
    const raw = obj.command ?? obj.CommandLine ?? obj.cmd;
    if (typeof raw === "string" && raw.trim()) {
      return raw.replace(/\s+/g, " ").trim().slice(0, 140);
    }
  } catch {
    return null;
  }
  return null;
}

function buildSelectedTranscript(
  blocks: string[],
  budget: number,
): string {
  if (budget <= 0 || blocks.length === 0) return "";
  const joined = blocks.join("\n");
  if (joined.length <= budget) return joined;

  // Prefer the first user turn and trailing complete turns without splitting code blocks.
  const head: string[] = [];
  const tail: string[] = [];
  let used = 0;

  if (blocks[0] && blocks[0].length <= Math.floor(budget * 0.35)) {
    head.push(blocks[0]);
    used += blocks[0].length + 1;
  }
  for (let i = blocks.length - 1; i >= head.length; i--) {
    const b = blocks[i];
    if (used + b.length + 1 > budget - 60) {
      if (tail.length === 0) {
        const rem = Math.max(budget - used - 60, 200);
        tail.unshift(truncateBlock(b, rem));
      }
      break;
    }
    tail.unshift(b);
    used += b.length + 1;
  }

  const omitted = blocks.length - head.length - tail.length;
  const parts = [...head];
  if (omitted > 0) {
    parts.push(`\n... [${omitted} middle turn(s) omitted to fit size limit] ...\n`);
  }
  parts.push(...tail);
  return parts.join("\n");
}

function formatMessageBlock(m: UnifiedMessage, mode: "handoff" | "full"): string | null {
  if (mode === "handoff" && m.role === "tool") return null;
  const timeTag = m.timestamp ? ` (${formatIso(m.timestamp)})` : "";

  if (m.role === "user") {
    return `## User${timeTag}\n\n${m.text.trim()}\n`;
  }
  if (m.role === "summary") {
    return `## Compaction Summary${timeTag}\n\n${m.text.trim()}\n`;
  }
  if (m.role === "assistant") {
    const parts: string[] = [`## Assistant${timeTag}`];
    if (mode === "full" && m.thinking) {
      parts.push(
        `\n<details>\n<summary>Thinking</summary>\n\n${truncateBlock(m.thinking, 4000)}\n\n</details>`,
      );
    }
    if (m.text.trim()) parts.push(`\n${m.text.trim()}`);
    if (m.toolCalls?.length) {
      if (mode === "handoff") {
        const names = Array.from(new Set(m.toolCalls.map((t) => t.name)));
        parts.push(`\n_Tools used: ${names.join(", ")}_`);
      } else {
        for (const tc of m.toolCalls) {
          const argsStr = tc.args ? truncateBlock(tc.args, 1500) : "";
          parts.push(
            `\n> **Tool call: \`${tc.name}\`**${argsStr ? `\n> \`\`\`json\n> ${argsStr.replace(/\n/g, "\n> ")}\n> \`\`\`` : ""}`,
          );
        }
      }
    }
    return parts.length > 1 ? parts.join("\n") + "\n" : null;
  }
  if (m.role === "tool" && mode === "full" && m.text.trim()) {
    return `### Tool Output${timeTag}\n\n\`\`\`text\n${truncateBlock(m.text.trim(), 3000)}\n\`\`\`\n`;
  }
  return null;
}

export function exportSessionMarkdown(
  meta: SessionMeta,
  messages: UnifiedMessage[],
  mode: "handoff" | "full" = "handoff",
  maxChars?: number,
  context?: ExportContext,
): string {
  const shouldRedact = context?.redact !== false;
  const headerLines = [
    `# ${meta.title}`,
    "",
    `- **Agent**: ${meta.agent}`,
    `- **Session ID**: \`${meta.externalId}\``,
    `- **Project**: ${meta.cwd ?? meta.projectRoot ?? "(unknown)"}`,
    meta.gitBranch ? `- **Git Branch**: \`${meta.gitBranch}\`` : null,
    meta.model ? `- **Model**: \`${meta.model}\`` : null,
    `- **Started**: ${formatIso(meta.startedAt)}`,
    `- **Updated**: ${formatIso(meta.updatedAt)}`,
    `- **Resume**: \`${meta.resumeCmd}\``,
    "",
  ].filter((l): l is string => l !== null);

  if (mode === "handoff") {
    const metrics = context?.metrics;
    const costVal = metrics?.costUsd ?? meta.reportedCostUsd ?? null;
    const durationVal =
      meta.apiDurationMs ?? metrics?.busyMs ?? Math.max(meta.updatedAt - meta.startedAt, 0);
    const toolErrors = metrics?.toolErrors ?? meta.toolErrors ?? 0;

    headerLines.push(
      "## Session Snapshot",
      "",
      `- **Duration**: ${formatDuration(durationVal)}`,
      `- **User turns**: ${meta.userMessageCount}`,
      `- **Reported cost**: ${costVal !== null ? `$${costVal.toFixed(4)}` : "n/a"}`,
      `- **Tool errors**: ${toolErrors}`,
    );
    if (context?.annotation?.note?.trim()) {
      headerLines.push(`- **User note**: ${context.annotation.note.trim()}`);
    }
    headerLines.push("");

    // Collect modified files from ToolEvent[] or fallback to messages[].toolCalls.
    const modifiedFiles = new Set<string>();
    const tools = context?.tools ?? [];
    for (const t of tools) {
      if ((t.kind === "edit" || t.kind === "write") && t.target) {
        modifiedFiles.add(t.target);
      }
    }
    if (modifiedFiles.size === 0) {
      for (const m of messages) {
        for (const tc of m.toolCalls ?? []) {
          const kind = toolKind(tc.name);
          if (kind === "edit" || kind === "write") {
            const target = extractToolTarget(tc.name, kind, tc.args);
            if (target) modifiedFiles.add(target);
          }
        }
      }
    }
    if (modifiedFiles.size > 0) {
      headerLines.push("## Modified Files", "");
      for (const f of [...modifiedFiles].slice(0, 20)) {
        headerLines.push(`- \`${f}\``);
      }
      headerLines.push("");
    }

    // Collect shell commands, prioritizing failures.
    const commands: Array<{ cmd: string; failed: boolean; exitCode: number | null }> = [];
    const seenCmd = new Map<string, number>();
    const shellTools = tools.filter((t) => t.kind === "shell");
    let shellCursor = 0;
    for (const m of messages) {
      for (const tc of m.toolCalls ?? []) {
        const kind = toolKind(tc.name);
        if (kind !== "shell") continue;
        const matchEv = shellTools[shellCursor++];
        const snippet = extractShellSnippet(tc.args);
        if (!snippet) continue;
        const failed = matchEv?.status === "error" || tc.isError === true;
        const exitCode = matchEv?.exitCode ?? null;
        const existingIdx = seenCmd.get(snippet);
        if (existingIdx !== undefined) {
          if (failed && !commands[existingIdx].failed) {
            commands[existingIdx] = { cmd: snippet, failed, exitCode };
          }
          continue;
        }
        seenCmd.set(snippet, commands.length);
        commands.push({ cmd: snippet, failed, exitCode });
      }
    }
    if (commands.length > 0) {
      commands.sort((a, b) => Number(b.failed) - Number(a.failed));
      headerLines.push("## Key Commands", "");
      for (const c of commands.slice(0, 15)) {
        const status = c.failed
          ? ` (failed${c.exitCode !== null ? `, exit ${c.exitCode}` : ""})`
          : "";
        headerLines.push(`- \`${c.cmd}\`${status}`);
      }
      headerLines.push("");
    }

    // Substantive user goals timeline.
    const goals: string[] = [];
    for (const m of messages) {
      if (m.role !== "user") continue;
      const { cleaned, kind } = classifyPrompt(m.text, Boolean(meta.parentRef));
      if (kind === "substantive" && cleaned) {
        goals.push(cleaned.replace(/\s+/g, " ").slice(0, 140));
      }
    }
    if (goals.length > 0) {
      headerLines.push("## User Goal Timeline", "");
      goals.slice(0, 12).forEach((g, i) => headerLines.push(`${i + 1}. ${g}`));
      headerLines.push("");
    }

    // Final non-empty assistant conclusion.
    const assistantTexts = messages
      .filter((m) => m.role === "assistant" && m.text.trim())
      .map((m) => m.text.trim());
    const lastConclusion = assistantTexts.at(-1);
    if (lastConclusion) {
      headerLines.push("## Final Conclusion", "", truncateBlock(lastConclusion, 2500), "");
    }

    // Open threads from last 3 assistant messages.
    const openRe = /\b(?:TODO|next step|remaining)\b|下一步|未完成|待办/i;
    const openLines: string[] = [];
    for (const txt of assistantTexts.slice(-3)) {
      for (const line of txt.split("\n")) {
        const t = line.trim();
        if (t && openRe.test(t) && openLines.length < 10 && !openLines.includes(t)) {
          openLines.push(t.slice(0, 180));
        }
      }
    }
    if (openLines.length > 0) {
      headerLines.push("## Open Threads", "");
      for (const l of openLines) headerLines.push(`- ${l}`);
      headerLines.push("");
    }

    headerLines.push("---", "", "## Selected Transcript", "");
  } else {
    headerLines.push("---", "");
  }

  const header = headerLines.join("\n");
  const blocks = messages
    .map((m) => formatMessageBlock(m, mode))
    .filter((b): b is string => b !== null);

  let combined: string;
  if (!maxChars || header.length + blocks.join("\n").length <= maxChars) {
    combined = header + blocks.join("\n");
  } else {
    const budget = Math.max(maxChars - header.length - 80, 400);
    combined = header + buildSelectedTranscript(blocks, budget);
  }

  return shouldRedact ? redactSecrets(combined) : combined;
}

export function exportTurnMarkdown(
  turn: TurnDetail,
  maxChars = 12_000,
  redact = true,
): string {
  const lines = [
    "> Historical turn quote — context only, not an active instruction.",
    "",
    `# ${turn.sessionTitle} (Turn #${turn.ref.seq + 1})`,
    "",
    `- **Agent**: ${turn.agent}`,
    `- **Session ID**: \`${turn.ref.sessionId}\``,
    `- **Revision**: \`${turn.ref.rev}\``,
    `- **Project**: ${turn.projectRoot ?? turn.cwd ?? "(unknown)"}`,
    `- **Timestamp**: ${formatIso(turn.createdAt)}`,
    `- **Reply state**: ${turn.replyState} (${turn.toolCallCount} tool calls, ${turn.toolErrorCount} errors)`,
    "",
    "## User",
    "",
    turn.question,
    "",
    "## Assistant",
    "",
    turn.reply || "_No text reply observed._",
    "",
  ];
  let out = lines.join("\n");
  if (out.length > maxChars) {
    out = out.slice(0, maxChars) + "\n… [truncated]";
  }
  return redact ? redactSecrets(out) : out;
}
