/*
 * What a proofdeck app can use, as TypeScript declarations. The daemon copies
 * this file, as is, into every app workspace as proofdeck-app.d.ts, so the
 * agent building an app can read it. It must stay self-contained: no imports.
 *
 * appSdkTypes.test.ts checks that proofdeck's real State and bridge still
 * match what is promised here.
 */

/** `import proofdeck from '/apps/sdk.js'` */
export interface ProofdeckSdk {
  /** Where the app is running: its name, version, and the repository picked in its toolbar. */
  getContext(): Promise<ProofdeckContext>;
  /** Everything proofdeck knows, as of now. Call again (or use onEvent) to see changes. */
  getState(): Promise<ProofdeckState>;
  /** The review of one change: its files with areas and risk, the agent's report, the evidence. */
  getReview(changeId: string): Promise<unknown>;
  /** One file of a change, before and after: { path, original, modified, ... }. */
  getDiff(changeId: string, path: string): Promise<unknown>;
  /**
   * A file from a repository proofdeck has run tasks in, read from git at `ref`
   * (default HEAD). `repo` defaults to the one picked in the app's toolbar.
   * `content` is null for binary or very large files.
   */
  readFile(path: string, options?: { repo?: string; ref?: string }): Promise<ProofdeckRepoFile>;
  /** Show a task or change in proofdeck itself. */
  open(target: { taskId: string } | { changeId: string }): Promise<null>;
  /**
   * Start an agent task, exactly as if it were started from proofdeck's New
   * task form, but recorded as started by this app. `repo` defaults to the
   * picked repository and must be one proofdeck has run tasks in.
   */
  createTask(prompt: string, options?: { repo?: string; autonomy?: 'ask' | 'auto' }): Promise<{ taskId: string; seq: number }>;
  /** Allow or deny an action an agent is waiting on (a task's pendingApprovals). */
  decideApproval(taskId: string, requestId: string, decision: 'allow' | 'deny', note?: string): Promise<{ ok: true }>;
  /** Send a message to an agent while its task is running. */
  sendMessage(taskId: string, text: string): Promise<{ ok: true }>;
  /**
   * This app's own storage, kept by proofdeck across reloads and versions.
   * Values are any JSON, up to 256 KB each and 5 MB in all. Use it instead of
   * localStorage, which the sandbox does not allow.
   */
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<null>;
    delete(key: string): Promise<null>;
    keys(prefix?: string): Promise<string[]>;
  };
  /**
   * Like window.fetch, but made by proofdeck's daemon, so it works with hosts
   * that do not send CORS headers. Request bodies are text. Requests to this
   * machine (localhost) are refused.
   */
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<ProofdeckResponse>;
  /** A model to think with: one completion, with no tools and no memory between calls. */
  claude: {
    complete(prompt: string, options?: { system?: string }): Promise<string>;
  };
  /**
   * Called with every new proofdeck event (an object with at least `type`,
   * `seq` and `ts`). Re-read state with getState() rather than folding events
   * yourself. Returns a function that stops the calls.
   */
  onEvent(listener: (event: { type: string; seq: number; ts: string }) => void): () => void;
  /** Called now (if known) and whenever the context changes, e.g. another repository is picked. */
  onContext(listener: (context: ProofdeckContext) => void): () => void;
}

export interface ProofdeckResponse {
  url: string;
  status: number;
  statusText: string;
  ok: boolean;
  /** Lower-case names. */
  headers: Record<string, string>;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ProofdeckContext {
  appId: string;
  appName: string;
  version: number;
  /** The repository picked in the app's toolbar, or null when proofdeck knows none yet. */
  repo: string | null;
  /** Every repository proofdeck has run tasks in, most recently used first. */
  repos: string[];
}

export interface ProofdeckRepoFile {
  repo: string;
  path: string;
  ref: string;
  size: number;
  content: string | null;
}

export interface ProofdeckState {
  /** Agent tasks, by id. */
  tasks: Record<string, ProofdeckTask>;
  /** Changes (ranges of commits someone has to understand), by id. Tasks and pull requests both produce them. */
  changes: Record<string, ProofdeckChange>;
  /** Pull requests proofdeck watches, by the id of the change each maps to. */
  pullRequests: Record<string, ProofdeckPullRequest>;
  /** seq of the last event included. */
  lastSeq: number;
}

export type ProofdeckTaskStatus = 'queued' | 'running' | 'awaiting_approval' | 'needs_review' | 'done' | 'failed' | 'discarded';

export interface ProofdeckTask {
  id: string;
  title: string;
  prompt: string;
  /** The repository the task runs against. */
  repoPath: string | null;
  /** done means merged. */
  status: ProofdeckTaskStatus;
  statusReason: string | null;
  /** True while an approved task's merge is under way. */
  merging: boolean;
  createdAt: string;
  updatedAt: string;
  branch: string | null;
  baseBranch: string | null;
  /** The agent's report on its latest run. */
  report: { summary: string; assumptions: string[]; uncertainties: string[] } | null;
  /** Agent actions waiting for a person to allow or deny. */
  pendingApprovals: { requestId: string; requestedAt: string; reason: string | null }[];
  commandsRun: number;
  commandsFailed: number;
  filesEdited: number;
  /** The changes this task produced, oldest first. */
  changeIds: string[];
}

export interface ProofdeckChangeFile {
  path: string;
  /** The named system area the path falls in, or "unmapped". */
  area: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  /** 0-100; higher means more worth a careful look. Absent on old changes. */
  risk?: number;
}

export interface ProofdeckChange {
  id: string;
  /** A local path for task changes; "owner/name" for pull requests. */
  repo: string;
  baseSha: string;
  headSha: string;
  origin: { kind: 'task' | 'pull_request'; ref: string };
  status: 'open' | 'merged' | 'closed';
  openedAt: string;
  updatedAt: string;
  files: ProofdeckChangeFile[];
  /** Decisions the agent reported making, with the alternatives it rejected. */
  decisions: { id: string; summary: string; rationale: string; alternativesRejected: string[]; files: string[] }[];
  /** What people had open while reviewing: facts, not scores. */
  exposures: { kind: 'file_diff' | 'decision' | 'summary'; target: string; actor: { id: string; displayName: string } | null; durationMs: number; headSha: string }[];
  approvals: { actor: { id: string; displayName: string } | null; headSha: string }[];
}

export interface ProofdeckPullRequest {
  changeId: string;
  /** "owner/name". */
  repo: string;
  number: number;
  title: string;
  url: string;
  /** GitHub login. */
  author: string;
  draft: boolean;
  status: 'open' | 'merged' | 'closed';
  /** Logins with an outstanding review request. */
  reviewRequested: string[];
  reviews: { reviewer: string; state: 'approved' | 'changes_requested' | 'commented' | 'dismissed'; headSha: string }[];
  checks: { status: 'pending' | 'passing' | 'failing'; total: number; failed: number } | null;
  updatedAt: string;
}
