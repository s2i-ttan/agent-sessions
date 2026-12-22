import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AdapterContext, AgentAdapter, AgentKind } from "../types.ts";
import { agyAdapter, loadAgyWorkspaceMap } from "./agy.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter, loadCodexTitleMap } from "./codex.ts";
import { piAdapter } from "./pi.ts";

export const allAdapters: AgentAdapter[] = [
  claudeAdapter,
  codexAdapter,
  piAdapter,
  agyAdapter,
];

export const adapterByAgent: Record<AgentKind, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  pi: piAdapter,
  agy: agyAdapter,
};

type CachedMap<T> = { sig: string; value: T };
const codexTitleCache = new Map<string, CachedMap<Map<string, string>>>();
const agyWorkspaceCache = new Map<string, CachedMap<Map<string, string>>>();

function fileSig(filePath: string): string {
  try {
    const s = fs.statSync(filePath);
    return `${Math.floor(s.mtimeMs)}:${s.size}`;
  } catch {
    return "missing";
  }
}

function loadCached<T>(
  cache: Map<string, CachedMap<T>>,
  filePath: string,
  loader: () => T,
): T {
  const sig = fileSig(filePath);
  const hit = cache.get(filePath);
  if (hit && hit.sig === sig) return hit.value;
  const value = loader();
  cache.set(filePath, { sig, value });
  return value;
}

export function createAdapterContext(homeDir = os.homedir()): AdapterContext {
  const codexIndex = path.join(homeDir, ".codex", "session_index.jsonl");
  const agyHistory = path.join(homeDir, ".gemini", "antigravity-cli", "history.jsonl");
  return {
    homeDir,
    codexTitles: loadCached(codexTitleCache, codexIndex, () => loadCodexTitleMap(homeDir)),
    agyWorkspaces: loadCached(agyWorkspaceCache, agyHistory, () => loadAgyWorkspaceMap(homeDir)),
  };
}

export function adapterForPath(
  filePath: string,
  homeDir = os.homedir(),
): AgentAdapter | null {
  const normalized = path.resolve(filePath);
  for (const adapter of allAdapters) {
    for (const dir of adapter.watchDirs(homeDir)) {
      const resolvedDir = path.resolve(dir);
      if (normalized.startsWith(resolvedDir + path.sep)) {
        if (
          adapter.agent === "claude" &&
          normalized.includes(`${path.sep}subagents${path.sep}`)
        ) {
          return null;
        }
        if (
          adapter.agent === "agy" &&
          !normalized.endsWith(`${path.sep}.system_generated${path.sep}logs${path.sep}transcript.jsonl`)
        ) {
          return null;
        }
        return adapter;
      }
    }
  }
  return null;
}
