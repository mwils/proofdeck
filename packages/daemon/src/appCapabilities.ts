import {
  AppCommandSchema,
  AppCompleteRequestSchema,
  AppFetchRequestSchema,
  AppStorageOpSchema,
  appActor,
  knownRepos,
  type Actor,
  type AppFetchResponse,
  type State,
} from '@proofdeck/shared';
import { FetchRefusedError, appFetch } from './appFetch';
import type { AppStorage } from './appStorage';
import type { ModelClient } from './modelClient';
import { TaskError, type TaskManager } from './taskManager';

export interface AppCapabilitiesOptions {
  state: () => State;
  tasks: TaskManager;
  storage: AppStorage;
  model: ModelClient;
  /** The proxy; replaced in tests. */
  fetch?: typeof appFetch;
  /** Model calls running at once across all apps. Default 2. */
  maxConcurrentCompletions?: number;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * What an app can do beyond reading: issue commands, keep its own storage,
 * reach other hosts, and ask a model. Every call names the app it is for;
 * that id comes from the proofdeck page hosting the app, never from the app.
 * Commands are recorded under the app's actor, so the log says which app did
 * what.
 */
export class AppCapabilities {
  private running = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly options: AppCapabilitiesOptions) {}

  private actor(appId: string): Actor {
    const app = this.options.state().apps[appId];
    if (!app) throw new TaskError(404, 'No such app');
    return appActor(app.id, app.name);
  }

  async command(appId: string, input: unknown): Promise<unknown> {
    const actor = this.actor(appId);
    const command = parse(AppCommandSchema, input);
    const { tasks } = this.options;
    switch (command.kind) {
      case 'createTask':
        // Only where the person has worked: an app cannot point an agent at any directory it likes.
        if (!knownRepos(this.options.state()).includes(command.repoPath)) {
          throw new TaskError(400, 'Apps can only start tasks in repositories proofdeck has run tasks in');
        }
        return tasks.createTask(
          { repoPath: command.repoPath, prompt: command.prompt, ...(command.autonomy ? { autonomy: command.autonomy } : {}) },
          actor,
        );
      case 'decideApproval':
        tasks.decideApproval(
          command.taskId,
          { requestId: command.requestId, decision: command.decision, ...(command.note ? { note: command.note } : {}) },
          actor,
        );
        return { ok: true };
      case 'sendMessage':
        await tasks.sendMessage(command.taskId, command.text, actor);
        return { ok: true };
    }
  }

  storage(appId: string, input: unknown): { result: unknown } {
    this.actor(appId);
    return { result: this.options.storage.run(appId, parse(AppStorageOpSchema, input)) };
  }

  async fetch(appId: string, input: unknown): Promise<AppFetchResponse> {
    this.actor(appId);
    const request = parse(AppFetchRequestSchema, input);
    try {
      return await (this.options.fetch ?? appFetch)(request);
    } catch (error) {
      if (error instanceof FetchRefusedError) throw new TaskError(400, error.message);
      throw new TaskError(409, `The request failed: ${errorMessage(error)}`);
    }
  }

  async complete(appId: string, input: unknown): Promise<{ text: string }> {
    this.actor(appId);
    const request = parse(AppCompleteRequestSchema, input);
    await this.slot();
    try {
      return await this.options.model.complete({ prompt: request.prompt, ...(request.system ? { system: request.system } : {}) });
    } catch (error) {
      throw new TaskError(409, errorMessage(error));
    } finally {
      this.release();
    }
  }

  private slot(): Promise<void> {
    if (this.running < (this.options.maxConcurrentCompletions ?? 2)) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.running -= 1;
  }
}

function parse<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new TaskError(400, `invalid request: ${result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  return result.data;
}
