export type AgentKind = "claude" | "codex" | "pi" | "agy";

export type ToolKind =
  | "shell"
  | "code"
  | "read"
  | "edit"
  | "write"
  | "search"
  | "web"
  | "mcp"
  | "subagent"
  | "plan"
  | "ask"
  | "other";

export type ToolStatus = "ok" | "error" | "interrupted" | "unknown";

export type PromptKind =
  | "interrupt"
  | "command"
  | "skill"
  | "shell"
  | "notification"
  | "delegated"
  | "attachment"
  | "short"
  | "substantive";

export type ProjectSource =
  | "git"
  | "cwd"
  | "tools"
  | "prompt"
  | "scratch"
  | "general";

export type ToolCall = {
  id?: string;
  name: string;
  args?: string;
  output?: string;
  isError?: boolean;
};

export type UnifiedMessage = {
  role: "user" | "assistant" | "tool" | "summary";
  timestamp: number | null;
  text: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  model?: string;
};

export type UsageEvent = {
  seq: number;
  ts: number | null;
  dayKey: string | null;
  model: string;
  modelRaw: string | null;
  effort: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  costUsd: number | null;
  durationMs: number | null;
  stopReason: string | null;
};

export type ToolEvent = {
  seq: number;
  ts: number | null;
  name: string;
  kind: ToolKind;
  target: string | null;
  status: ToolStatus;
  exitCode: number | null;
  durationMs: number | null;
};

export type ParseStats = {
  totalLines: number;
  badLines: number;
  unknownTypes: Record<string, number>;
  truncated: boolean;
  branchVerified?: boolean;
  parseError?: string;
};

export type SessionMetrics = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  costUsd: number | null;
  busyMs: number | null;
  toolCalls: number;
  toolErrors: number;
};

export type SessionAnnotation = {
  sessionId: string;
  starred: boolean;
  tags: string[];
  note: string;
  customTitle: string | null;
  arenaWinner: boolean;
  updatedAt: number;
};

export type PromptTemplate = {
  id: string;
  title: string;
  body: string;
  category: string;
  tags: string[];
  sourceSessionId: string | null;
  useCount: number;
  createdAt: number;
  updatedAt: number;
};

export type TurnRef = {
  sessionId: string;
  seq: number;
  rev: string;
};

export type TurnDetail = {
  ref: TurnRef;
  sessionTitle: string;
  agent: AgentKind;
  cwd: string | null;
  projectRoot: string | null;
  createdAt: number;
  question: string;
  reply: string;
  replyState: "text_observed" | "tools_only" | "no_reply";
  assistantTextCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  omittedAssistantTexts: number;
  truncated: boolean;
  previousSeq: number | null;
  nextSeq: number | null;
  messageIndex: number;
};

export type PromptOutlineItem = {
  seq: number;
  messageIndex: number;
  preview: string;
  createdAt: number;
  kind: PromptKind;
};

export type SessionMeta = {
  id: string;
  agent: AgentKind;
  externalId: string;
  title: string;
  preview: string;
  cwd: string | null;
  projectName: string | null;
  gitBranch: string | null;
  model: string | null;
  startedAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount: number;
  sourcePath: string;
  fileMtime: number;
  fileSize: number;
  resumeCmd: string;
  archived: boolean;
  tokensByModel?: Record<string, number>;
  parserVersion?: number;
  projectionRev?: string | null;
  parentRef?: string | null;
  projectRoot?: string | null;
  projectSource?: ProjectSource | null;
  firstPromptKey?: string | null;
  reportedCostUsd?: number | null;
  apiDurationMs?: number | null;
  toolDurationMs?: number | null;
  linesAdded?: number | null;
  linesRemoved?: number | null;
  compactionCount?: number;
  maxErrorStreak?: number;
  agentVersion?: string | null;
  parseStats?: ParseStats | null;
  childCount?: number;
  childrenCostUsd?: number | null;
  costUsd?: number | null;
  toolErrors?: number;
  matchSnippet?: string;
  starred?: boolean;
  tags?: string[];
  note?: string;
  customTitle?: string | null;
  arenaWinner?: boolean;
};

export type ParsedSession = {
  meta: SessionMeta;
  messages: UnifiedMessage[];
  searchText: string;
  tokensByModel: Map<string, number>;
  usage: UsageEvent[];
  tools: ToolEvent[];
  parentRef: string | null;
  projectRoot: string | null;
  projectSource: ProjectSource;
  firstPromptKey: string | null;
  reportedCostUsd: number | null;
  apiDurationMs: number | null;
  toolDurationMs: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
  compactionCount: number;
  maxErrorStreak: number;
  agentVersion: string | null;
  parseStats: ParseStats;
  projectionRev: string;
};

export type AdapterContext = {
  codexTitles: Map<string, string>;
  agyWorkspaces: Map<string, string>;
  homeDir: string;
};

export type DiscoveryResult = {
  files: string[];
  complete: boolean;
  dirExists: boolean;
  readErrors: number;
};

export type AgentAdapter = {
  agent: AgentKind;
  watchDirs: (homeDir?: string) => string[];
  discoverFiles: (homeDir?: string) => string[];
  discoverFilesDetailed?: (homeDir?: string) => DiscoveryResult;
  parseFile: (
    filePath: string,
    stat: { mtimeMs: number; size: number },
    context?: AdapterContext,
  ) => ParsedSession | null;
};

export type SessionQuery = {
  agent?: AgentKind;
  project?: string;
  q?: string;
  from?: number;
  to?: number;
  includeArchived?: boolean;
  includeChildren?: boolean;
  sort?: "updated" | "relevance" | "cost";
  onlyIds?: string[];
  limit?: number;
  offset?: number;
};

export type SessionStats = {
  total: number;
  byAgent: Record<AgentKind, number>;
  projects: Array<{
    name: string;
    cwd: string | null;
    projectRoot?: string | null;
    count: number;
    costUsd?: number | null;
    outputTokens?: number;
  }>;
  tokenUsage: Array<{ cwd: string | null; model: string; tokens: number }>;
  lastUpdatedAt: number | null;
};

export type PromptQuery = {
  agent?: AgentKind;
  project?: string;
  cwd?: string;
  unmapped?: boolean;
  kind?: PromptKind | "all";
  minSessions?: number;
  q?: string;
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
  topLimit?: number;
};

export type PromptEntry = {
  sessionId: string;
  seq: number;
  rev: string;
  agent: AgentKind;
  projectName: string | null;
  cwd: string | null;
  projectRoot?: string | null;
  sessionTitle: string;
  text: string;
  kind: PromptKind;
  tag: string | null;
  createdAt: number;
};

export type TopPrompt = {
  text: string;
  normText: string;
  kind: PromptKind;
  tag: string | null;
  count: number;
  sessionCount: number;
  lastUsedAt: number;
  latestSessionId: string;
  latestSeq: number;
  latestRev: string;
};
