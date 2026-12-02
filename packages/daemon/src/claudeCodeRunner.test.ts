import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentEvent } from './agentRunner';
import { ClaudeCodeRunner, ClaudeStreamParser } from './claudeCodeRunner';
import { waitFor } from './testing';

// Lines in the shape Claude Code 2.x emits with --output-format stream-json,
// trimmed from a captured session.
const line = (value: unknown) => JSON.stringify(value);
const init = line({ type: 'system', subtype: 'init', cwd: '/wt', session_id: 'sess-1', tools: [] });
const assistant = (...content: unknown[]) =>
  line({ type: 'assistant', message: { role: 'assistant', content }, session_id: 'sess-1' });
const toolResult = (id: string, content: unknown, isError: boolean, detail?: unknown) =>
  line({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
    tool_use_result: detail,
  });
const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });

describe('ClaudeStreamParser', () => {
  it('maps a session to agent events', () => {
    let clock = 1000;
    const parser = new ClaudeStreamParser(() => clock);
    const feed = (text: string, advance = 0) => {
      clock += advance;
      return parser.parse(text);
    };

    expect(feed(init)).toEqual([{ type: 'session', sessionId: 'sess-1' }]);
    expect(feed(assistant({ type: 'text', text: 'Creating the file.' }, toolUse('t1', 'Write', { file_path: '/wt/hello.txt', content: 'hello\n' })))).toEqual([
      { type: 'message', text: 'Creating the file.' },
    ]);
    expect(feed(line({ type: 'rate_limit_event', rate_limit_info: {} }))).toEqual([]);
    expect(feed(toolResult('t1', 'File created successfully', false, { type: 'create', filePath: '/wt/hello.txt' }))).toEqual([
      { type: 'file_edit', path: '/wt/hello.txt', kind: 'create' },
    ]);

    expect(feed(assistant(toolUse('t2', 'Bash', { command: 'pnpm test' })))).toEqual([]);
    expect(feed(toolResult('t2', 'Exit code 2\n1 test failed', true, 'Error: Exit code 2'), 1500)).toEqual([
      { type: 'command', command: 'pnpm test', exitCode: 2, durationMs: 1500, output: 'Exit code 2\n1 test failed' },
    ]);

    expect(feed(assistant(toolUse('t3', 'Edit', { file_path: '/wt/src/a.ts', old_string: 'a', new_string: 'b' })))).toEqual([]);
    expect(feed(toolResult('t3', [{ type: 'text', text: 'updated' }], false, { filePath: '/wt/src/a.ts' }))).toEqual([
      { type: 'file_edit', path: '/wt/src/a.ts', kind: 'modify' },
    ]);

    expect(feed(assistant(toolUse('t4', 'Bash', { command: 'echo ok' })))).toEqual([]);
    expect(feed(toolResult('t4', 'ok', false, { stdout: 'ok', stderr: '' }), 20)).toEqual([
      { type: 'command', command: 'echo ok', exitCode: 0, durationMs: 20, output: 'ok' },
    ]);

    expect(feed(line({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'sess-1' }))).toEqual([
      { type: 'result', text: 'done', isError: false },
    ]);
  });

  it('does not report an edit that was refused, and treats an unlabelled failure as exit 1', () => {
    const parser = new ClaudeStreamParser(() => 0);
    parser.parse(assistant(toolUse('t1', 'Write', { file_path: '/wt/x', content: '' }), toolUse('t2', 'Bash', { command: 'rm -rf /' })));
    expect(parser.parse(toolResult('t1', 'Permission denied', true))).toEqual([]);
    expect(parser.parse(toolResult('t2', 'This command requires approval', true))).toEqual([
      { type: 'command', command: 'rm -rf /', exitCode: 1, durationMs: 0, output: 'This command requires approval' },
    ]);
  });

  it('ignores reads, unknown messages, and lines that are not JSON', () => {
    const parser = new ClaudeStreamParser();
    parser.parse(assistant(toolUse('t1', 'Read', { file_path: '/wt/x' })));
    expect(parser.parse(toolResult('t1', 'contents', false))).toEqual([]);
    expect(parser.parse('not json')).toEqual([]);
    expect(parser.parse(line({ type: 'something_new' }))).toEqual([]);
    expect(parser.parse(line({ type: 'result', is_error: true, result: 'Credit balance too low' }))).toEqual([
      { type: 'result', text: 'Credit balance too low', isError: true },
    ]);
  });
});

/*
 * A stand-in for the CLI: speaks the same line protocol on stdin/stdout, so
 * the process handling is tested without the real agent.
 */
const STUB = `
import { createInterface } from 'node:readline';
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const args = process.argv.slice(2);
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
out({ type: 'system', subtype: 'init', session_id: resume ?? 'stub-session' });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'args: ' + args.join(' ') }] } });
let turnOpen = false;
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content;
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'got: ' + text }] } });
  if (text === 'crash') { process.stderr.write('boom'); process.exit(3); }
  if (text === 'hang' || turnOpen) { turnOpen = true; if (text === 'finish') out({ type: 'result', is_error: false, result: 'finished after steer' }); continue; }
  out({ type: 'result', is_error: false, result: 'done: ' + text });
}
`;

describe('ClaudeCodeRunner', () => {
  let dir: string;
  let stub: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'proofdeck-stub-'));
    stub = join(dir, 'stub.mjs');
    writeFileSync(stub, STUB);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const runner = (extra = {}) => new ClaudeCodeRunner({ command: process.execPath, commandArgs: [stub], killAfterMs: 200, ...extra });
  const collect = async (stream: AsyncIterable<AgentEvent>, into: AgentEvent[] = []) => {
    for await (const event of stream) into.push(event);
    return into;
  };
  const texts = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'message' ? [e.text] : []));

  it('runs a turn in headless streaming mode and ends at the result', async () => {
    const events = await collect(runner({ allowedTools: ['Bash(pnpm test:*)'] }).start(dir, 'hello'));
    expect(events[0]).toEqual({ type: 'session', sessionId: 'stub-session' });
    expect(texts(events)[0]).toBe(
      'args: -p --output-format stream-json --input-format stream-json --verbose --permission-mode acceptEdits --allowedTools Bash(pnpm test:*)',
    );
    expect(texts(events)[1]).toBe('got: hello');
    expect(events.at(-1)).toEqual({ type: 'result', text: 'done: hello', isError: false });
  });

  it('continues the same session on later turns, and resumes one it is handed', async () => {
    const first = runner();
    await collect(first.start(dir, 'one'));
    expect(texts(await collect(first.start(dir, 'two')))[0]).toMatch(/--resume stub-session$/);

    const fresh = await collect(runner().start(dir, 'three', { resumeSessionId: 'earlier' }));
    expect(fresh[0]).toEqual({ type: 'session', sessionId: 'earlier' });
  });

  it('delivers a message to a running turn', async () => {
    const live = runner();
    const events: AgentEvent[] = [];
    const done = collect(live.start(dir, 'hang'), events);
    await waitFor(() => texts(events).includes('got: hang'), 'turn to start');
    await live.sendMessage('finish');
    await done;
    expect(texts(events)).toContain('got: finish');
    expect(events.at(-1)).toEqual({ type: 'result', text: 'finished after steer', isError: false });
    await expect(live.sendMessage('too late')).rejects.toThrow(/no turn is running/);
  });

  it('interrupt stops the turn without a result', async () => {
    const live = runner();
    const events: AgentEvent[] = [];
    const done = collect(live.start(dir, 'hang'), events);
    await waitFor(() => texts(events).includes('got: hang'), 'turn to start');
    await live.interrupt();
    await done;
    expect(events.some((e) => e.type === 'result' || e.type === 'error')).toBe(false);
  });

  it('reports a crash and a missing executable as errors', async () => {
    const crashed = await collect(runner().start(dir, 'crash'));
    expect(crashed.at(-1)).toEqual({ type: 'error', message: 'agent exited with code 3: boom' });

    const missing = await collect(new ClaudeCodeRunner({ command: join(dir, 'no-such-binary') }).start(dir, 'x'));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ type: 'error', message: expect.stringMatching(/could not start the agent/) as string });
  });
});
