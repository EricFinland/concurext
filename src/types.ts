export type Lang = "typescript" | "tsx" | "python";

export interface SymbolInfo {
  /** `<repo-relative path>#<kind>:<qualified name>` or `<path>#file`. */
  id: string;
  kind: string;
  /** Qualified name, for example `UserRepo.findById`. */
  name: string;
  file: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  exported: boolean;
  /** Normalized exported surface. Null for symbols that are not part of the contract. */
  contract: string | null;
}

export interface FileIndex {
  file: string;
  lang: Lang | null;
  /** True when the parser reported syntax errors. Contract diffs are skipped for such files. */
  hasErrors: boolean;
  symbols: SymbolInfo[];
  /** Raw import specifiers as written in the source. */
  imports: string[];
  /** Identifier name to the first line (1-based) where it appears outside an import. */
  identifiers: Map<string, number>;
  /** Names that appear inside import statements. */
  importedNames: Set<string>;
}

export type DeltaKind = "signature" | "type" | "added" | "removed" | "reverted";

export interface ContractDelta {
  symbol: string;
  file: string;
  kind: DeltaKind;
  before: string | null;
  after: string | null;
}

export type Priority = 0 | 1 | 2 | 3 | 4;

export type NoticeKind = "contract_change" | "lease_overlap" | "edit_overlap" | "duplicate_intent";

export interface NoticePayload {
  /** Display label of the peer session, for example `claude-code:7f3a91c2`. */
  peer: string;
  peerBranch?: string;
  peerIntent?: string;
  symbol?: string;
  file?: string;
  before?: string | null;
  after?: string | null;
  deltaKind?: DeltaKind;
  usage?: string;
  symbols?: string[];
  status?: string;
  ownIntent?: string;
  similarity?: number;
}

export interface Notice {
  id: string;
  toSession: string;
  kind: NoticeKind;
  subject: string;
  priority: Priority;
  stateHash: string;
  payload: NoticePayload;
  status: "pending" | "delivered" | "withdrawn";
  createdAt: number;
}

export interface BoardPeer {
  label: string;
  branch: string;
  intent: string | null;
  editing: string[];
}

export interface RepoInfo {
  /** Absolute path of the worktree root. */
  workspace: string;
  /** Repo identity: absolute git common dir, shared by all worktrees of a repo. */
  repo: string;
  branch: string;
}

/** Vendor-neutral view of one hook call, produced by an adapter. */
export interface HookEvent {
  vendor: string;
  sessionId: string;
  cwd: string;
  kind: "session_start" | "prompt" | "pre_tool" | "post_tool" | "session_end" | "other";
  model?: string;
  prompt?: string;
  tool?: ToolCall;
  /** A Codex patch can touch multiple paths in one tool call. */
  tools?: ToolCall[];
  endReason?: string;
}

export type ToolCall =
  | { type: "edit"; file: string; edits: { oldText: string; newText: string; all: boolean }[] }
  | { type: "write"; file: string }
  | { type: "read"; file: string }
  | { type: "todos"; inProgress: string | null }
  /** A task tool created a task. The id comes from the tool response, so post-tool only. */
  | {
      type: "task_create";
      taskId: string | null;
      subject: string | null;
      description: string | null;
    }
  /** A task tool changed a task. Only the fields the agent passed are set. */
  | {
      type: "task_update";
      taskId: string;
      status: string | null;
      subject: string | null;
      description: string | null;
    }
  | { type: "other" };

export interface HookResult {
  /** Text to inject into the session's context, or null for nothing. */
  context: string | null;
}
