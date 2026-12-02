import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fold } from '@proofdeck/shared';
import { EventStore } from '../../eventStore';
import { Poller } from '../poller';
import { FakeGitHub } from './fakeGitHub';
import { GitHubConnector } from './githubConnector';

const TOKEN = 'ghp_DISTINCTIVE_leakcanary_7f3a9c21e5b0';
const REPO = 'acme/app';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'proofdeck-token-'));
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const stringify = (args: unknown[]) =>
  args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack ?? ''}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ');

describe('the GitHub token', () => {
  it('never reaches a log line, an event, or the database file, even through failures', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(stringify(args));
      });
    }
    const log = (line: string) => lines.push(line);

    const store = new EventStore(join(dir, 'events.db'));
    const github = new FakeGitHub({ now: () => Date.now() }).requireToken(TOKEN);
    github
      .addPullRequest(REPO, { number: 1, author: 'alice', headSha: 'h1', requestedReviewers: ['me'] })
      .addReview(REPO, 1, { id: 1, reviewer: 'bob', state: 'COMMENTED' })
      .setCheckRuns(REPO, 'h1', [{ name: 'ci', status: 'completed', conclusion: 'failure' }]);
    const connector = new GitHubConnector({
      repos: [REPO],
      login: 'me',
      token: () => Promise.resolve(TOKEN),
      fetch: github.fetch,
      log,
    });
    const poller = new Poller({ connectors: [connector], state: () => fold(store.read()), append: (event) => store.append(event), log });

    const round = async () => {
      await poller.pollOnce();
      // Past any backoff or rate-limit pause.
      vi.setSystemTime(Date.now() + 3_600_000);
    };

    await round(); // observe
    // A network error whose message echoes request config, as some HTTP clients do.
    github.failNext({ kind: 'network', message: `connect ECONNREFUSED; headers: {"authorization":"Bearer ${TOKEN}"}` });
    await round();
    github.failNext({ kind: 'status', status: 401 });
    await round();
    github.failNext({ kind: 'status', status: 500 });
    await round();
    github.failNext({ kind: 'malformed' });
    await round();
    github.passNext(1).rateLimitNext(1);
    await round();
    github.setHead(REPO, 1, 'h2').addPullRequest(REPO, { number: 2, author: 'me', headSha: 'h3' });
    github.passNext(2).failNext({ kind: 'network', message: `token=${TOKEN}` });
    await round();
    github.merge(REPO, 1);
    await round();
    await poller.stop();

    // The scenario did exercise both success and failure.
    const events = store.read();
    expect(events.map((event) => event.type)).toContain('PullRequestMerged');
    expect(lines.some((line) => line.includes('network error'))).toBe(true);
    expect(lines.some((line) => line.includes('HTTP 401'))).toBe(true);
    expect(lines.some((line) => line.includes('HTTP 500'))).toBe(true);
    expect(lines.some((line) => line.includes('not valid JSON'))).toBe(true);
    expect(lines.some((line) => line.includes('rate limited'))).toBe(true);
    expect(github.requests.every((request) => request.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);

    for (const line of lines) expect(line).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain(TOKEN);

    // Raw bytes on disk, including -wal and -shm, before and after close (which checkpoints the WAL).
    const filesOnDisk = () => readdirSync(dir).map((name) => ({ name, bytes: readFileSync(join(dir, name)) }));
    const open = filesOnDisk();
    expect(open.map((file) => file.name)).toContain('events.db-wal');
    store.close();
    for (const { name, bytes } of [...open, ...filesOnDisk()]) {
      expect(bytes.includes(TOKEN), name).toBe(false);
      expect(bytes.includes(Buffer.from(TOKEN, 'utf16le')), name).toBe(false);
    }
  });
});
