import { ServerMessageSchema, applyEvent, initialState, type Event, type State } from '@proofdeck/shared';

export interface SocketHandlers {
  onOpen(): void;
  onMessage(data: string): void;
  onClose(): void;
}

/** Opens a socket and reports its lifecycle. Injected so tests can script or swap the transport. */
export type Connect = (url: string, handlers: SocketHandlers) => { close(): void };

export const browserConnect: Connect = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.onopen = () => handlers.onOpen();
  socket.onmessage = (message) => handlers.onMessage(String(message.data));
  socket.onclose = () => handlers.onClose();
  return { close: () => socket.close() };
};

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting';

export interface StreamSnapshot {
  state: State;
  connection: ConnectionStatus;
}

export interface EventStreamOptions {
  /** WebSocket URL of the daemon's event stream, without a query string. */
  url: string;
  connect?: Connect;
  /** Delay before reconnect attempt n (0-based). */
  reconnectDelayMs?: (attempt: number) => number;
}

const defaultDelay = (attempt: number) => Math.min(250 * 2 ** attempt, 5000);

/**
 * Keeps a folded copy of the daemon's state, fed only by the event stream.
 *
 * Reconnect safety rests on two things: every (re)connect asks for events
 * after the last seq this client folded, so nothing is skipped; and the fold
 * ignores any seq it has already applied, so nothing is counted twice.
 */
export class EventStreamClient {
  private snapshot: StreamSnapshot = { state: initialState, connection: 'connecting' };
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: Event) => void>();
  private readonly connect: Connect;
  private readonly delay: (attempt: number) => number;
  private socket: { close(): void } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped per connection so callbacks from a superseded socket are ignored. */
  private generation = 0;
  private attempt = 0;
  private running = false;

  constructor(private readonly options: EventStreamOptions) {
    this.connect = options.connect ?? browserConnect;
    this.delay = options.reconnectDelayMs ?? defaultDelay;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.open();
  }

  stop(): void {
    this.running = false;
    this.generation++;
    clearTimeout(this.timer);
    this.socket?.close();
    this.socket = undefined;
  }

  getSnapshot = (): StreamSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Called with each event as it is folded in: once per event, never for a
   * replayed one already applied. Returns an unsubscribe function.
   */
  onEvent = (listener: (event: Event) => void): (() => void) => {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  };

  private open(): void {
    const generation = ++this.generation;
    const current = () => this.running && generation === this.generation;
    const url = `${this.options.url}?afterSeq=${this.snapshot.state.lastSeq}`;

    this.socket = this.connect(url, {
      onOpen: () => {
        if (current()) this.attempt = 0;
      },
      onMessage: (data) => {
        if (current()) this.receive(data);
      },
      onClose: () => {
        if (!current()) return;
        this.update({ connection: 'reconnecting' });
        this.timer = setTimeout(() => this.open(), this.delay(this.attempt++));
      },
    });
  }

  private receive(data: string): void {
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    const message = ServerMessageSchema.safeParse(json);
    if (!message.success) {
      console.warn('ignoring unrecognised stream message', message.error.issues);
      return;
    }
    if (message.data.type === 'event') {
      const { event } = message.data;
      const state = applyEvent(this.snapshot.state, event);
      if (state === this.snapshot.state) return;
      this.update({ state });
      for (const listener of this.eventListeners) {
        try {
          listener(event);
        } catch (error) {
          console.error('event listener failed', error);
        }
      }
    } else {
      this.update({ connection: 'live' });
    }
  }

  private update(patch: Partial<StreamSnapshot>): void {
    const next = { ...this.snapshot, ...patch };
    if (next.state === this.snapshot.state && next.connection === this.snapshot.connection) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}
