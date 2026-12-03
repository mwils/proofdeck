import {
  type AppCommand,
  type AppCompleteRequest,
  type AppFetchRequest,
  type AppStorageOp,
  BRIDGE_CONNECT,
  BRIDGE_HELLO,
  BridgeRequestSchema,
  type AppContext,
  type BridgeMessage,
  type BridgeRequest,
  type Event,
  type RepoFileQuery,
  type State,
} from '@proofdeck/shared';

/** What the bridge can do on an app's behalf. Injected, so tests can stand in for the daemon. */
export interface BridgeDeps {
  getState(): State;
  context(): AppContext;
  /** Subscribe to each new event. Returns an unsubscribe function. */
  onEvent(listener: (event: Event) => void): () => void;
  review(changeId: string): Promise<unknown>;
  diff(changeId: string, path: string): Promise<unknown>;
  readRepoFile(query: RepoFileQuery): Promise<unknown>;
  open(target: { taskId: string } | { changeId: string }): void;
  /** Sent to the daemon for this app; it records them under the app's actor. */
  command(command: AppCommand): Promise<unknown>;
  storage(op: AppStorageOp): Promise<unknown>;
  fetch(request: AppFetchRequest): Promise<unknown>;
  complete(request: AppCompleteRequest): Promise<unknown>;
}

/** The app frame's window, as far as the host needs it. */
export interface FrameWindow {
  postMessage(message: unknown, targetOrigin: string, transfer: Transferable[]): void;
}

export type BridgeStatus = 'waiting' | 'connected' | 'closed';

/**
 * The host end of one app frame's bridge.
 *
 * The frame says hello on window.parent and is answered once with a
 * MessagePort; every request and push after that travels on the port. The
 * frame is sandboxed into an opaque origin, so the host cannot check where a
 * message came from by origin. It relies on two things instead:
 *
 * - only the first document loaded into the frame is ever given a port. If
 *   the frame navigates (its iframe fires `load` a second time), the port is
 *   closed and never replaced, so a page the app navigated to gets nothing;
 * - requests are validated against the bridge's schema. Reads are what the
 *   person could see in proofdeck; commands go to the daemon for this app,
 *   which records them under the app's own actor, never the person's.
 */
export class AppBridgeHost {
  private port: MessagePort | null = null;
  private loads = 0;
  private stopEvents: (() => void) | null = null;
  private current: BridgeStatus = 'waiting';
  private readonly statusListeners = new Set<(status: BridgeStatus) => void>();

  constructor(
    private readonly frame: () => FrameWindow | null,
    private readonly deps: BridgeDeps,
    private readonly createChannel: () => MessageChannel = () => new MessageChannel(),
  ) {}

  get status(): BridgeStatus {
    return this.current;
  }

  onStatus(listener: (status: BridgeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Feed every `message` event the hosting window receives. Anything not from this frame is ignored. */
  handleWindowMessage(event: { source: unknown; data: unknown }): void {
    const frame = this.frame();
    if (!frame || event.source !== frame || this.current !== 'waiting') return;
    if (!isRecord(event.data) || event.data.type !== BRIDGE_HELLO) return;
    const channel = this.createChannel();
    this.port = channel.port1;
    this.port.onmessage = (message: MessageEvent) => void this.handleRequest(message.data);
    frame.postMessage({ type: BRIDGE_CONNECT }, '*', [channel.port2]);
    this.setStatus('connected');
    this.pushContext();
  }

  /** Call from the iframe's `load` event. A second load means the frame navigated away from the app. */
  frameLoaded(): void {
    this.loads += 1;
    if (this.loads > 1) this.close();
  }

  /** Tell the app its context changed (another repo was picked, say). */
  pushContext(): void {
    this.send({ type: 'context', context: this.deps.context() });
  }

  close(): void {
    this.stopEvents?.();
    this.stopEvents = null;
    this.port?.close();
    this.port = null;
    this.setStatus('closed');
  }

  private setStatus(status: BridgeStatus): void {
    if (status === this.current) return;
    this.current = status;
    for (const listener of this.statusListeners) listener(status);
  }

  private send(message: BridgeMessage): void {
    this.port?.postMessage(message);
  }

  private async handleRequest(data: unknown): Promise<void> {
    const parsed = BridgeRequestSchema.safeParse(data);
    if (!parsed.success) {
      if (isRecord(data) && typeof data.id === 'number') {
        const method = typeof data.method === 'string' ? data.method : 'that request';
        this.send({ type: 'response', id: data.id, ok: false, error: `The bridge does not offer ${method}` });
      }
      return;
    }
    const { id } = parsed.data;
    try {
      this.send({ type: 'response', id, ok: true, result: await this.run(parsed.data) });
    } catch (error) {
      this.send({ type: 'response', id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async run(request: BridgeRequest): Promise<unknown> {
    switch (request.method) {
      case 'getContext':
        return this.deps.context();
      case 'getState':
        return this.deps.getState();
      case 'subscribe':
        this.stopEvents ??= this.deps.onEvent((event) => this.send({ type: 'event', event }));
        return null;
      case 'unsubscribe':
        this.stopEvents?.();
        this.stopEvents = null;
        return null;
      case 'getReview':
        return this.deps.review(request.params.changeId);
      case 'getDiff':
        return this.deps.diff(request.params.changeId, request.params.path);
      case 'readFile': {
        const repo = request.params.repo ?? this.deps.context().repo;
        if (!repo) throw new Error('No repository is picked for this app');
        return this.deps.readRepoFile({ ...request.params, repo });
      }
      case 'open':
        this.deps.open(request.params);
        return null;
      case 'createTask': {
        const { repo = this.deps.context().repo, prompt, autonomy } = request.params;
        if (!repo) throw new Error('No repository is picked for this app');
        return this.deps.command({ kind: 'createTask', repoPath: repo, prompt, ...(autonomy ? { autonomy } : {}) });
      }
      case 'decideApproval':
        return this.deps.command({ kind: 'decideApproval', ...request.params });
      case 'sendMessage':
        return this.deps.command({ kind: 'sendMessage', ...request.params });
      case 'storage':
        return this.deps.storage(request.params);
      case 'fetch':
        return this.deps.fetch(request.params);
      case 'complete':
        return this.deps.complete(request.params);
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
