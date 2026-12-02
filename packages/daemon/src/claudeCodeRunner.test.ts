import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentAction } from '@proofdeck/shared';
import type { AgentEvent, Authorization } from './agentRunner';
import { ClaudeCodeRunner, ClaudeStreamParser } from './claudeCodeRunner';
import { gate, waitFor } from './testing';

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

  it('reports the calls the classifier turned down, out of those that were deferred to it', () => {
    const deferred = new Map<string, AgentAction>([['toolu_1', { kind: 'shell', command: 'make deploy' }]]);
    const parser = new ClaudeStreamParser(Date.now, undefined, deferred);
    const result = (denials: unknown) =>
      line({ type: 'result', subtype: 'success', is_error: false, result: 'done', permission_denials: denials });
    const denial = (id: string) => ({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'whatever' } });
    expect(parser.parse(result([denial('toolu_1'), denial('toolu_2'), 'junk']))).toEqual([
      { type: 'action_refused', action: { kind: 'shell', command: 'make deploy' } },
      { type: 'result', text: 'done', isError: false },
    ]);
    expect(parser.parse(result(undefined))).toEqual([{ type: 'result', text: 'done', isError: false }]);
    expect(new ClaudeStreamParser().parse(result([denial('toolu_1')]))).toEqual([{ type: 'result', text: 'done', isError: false }]);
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
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const args = process.argv.slice(2);
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
const mode = args.includes('--permission-mode') ? args[args.indexOf('--permission-mode') + 1] : 'default';
const denials = [];
const settings = args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]) : {};

// Like the CLI: run each PreToolUse hook command through a shell with the
// call as JSON on stdin. Exit 2 blocks (stderr is the reason); exit 0 may
// print a decision; anything else falls through, which this stub lets run.
const runHook = (command, payload) => new Promise((resolve) => {
  const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  child.on('close', (code) => resolve({ code, stdout, stderr }));
  child.stdin.end(JSON.stringify(payload));
});
const permission = async (name, input, id) => {
  for (const group of settings.hooks?.PreToolUse ?? []) {
    for (const hook of group.hooks) {
      const payload = { session_id: 'stub-session', transcript_path: '/tmp/stub.jsonl', cwd: process.cwd(), permission_mode: 'default',
        hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: id };
      const { code, stdout, stderr } = await runHook(hook.command, payload);
      if (code === 2) return 'PreToolUse:' + name + ' hook error: ' + stderr;
      const decision = code === 0 && stdout.trim() ? JSON.parse(stdout).hookSpecificOutput : undefined;
      if (decision?.permissionDecision === 'deny') return 'PreToolUse:' + name + ' hook error: ' + decision.permissionDecisionReason;
      if (decision?.permissionDecision === 'allow') return null;
    }
  }
  // Nothing decided: in auto mode the classifier does. This one dislikes "risky".
  if (mode === 'auto' && JSON.stringify(input).includes('risky')) {
    denials.push({ tool_name: name, tool_use_id: id, tool_input: input });
    return 'Permission for this action was denied by the auto mode classifier';
  }
  return null;
};
let calls = 0;
const useTool = async (name, input, gated) => {
  const id = 'toolu_' + ++calls;
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const refusal = gated ? await permission(name, input, id) : null;
  const content = refusal ?? (name === 'Bash' ? 'ran: ' + input.command : 'ok');
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: refusal !== null }] },
    tool_use_result: name === 'Write' ? { type: 'create' } : {} });
};

out({ type: 'system', subtype: 'init', session_id: resume ?? 'stub-session' });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'args: ' + args.join(' ') }] } });
if (process.env.PROOFDECK_HOOK_PORT) out({ type: 'assistant', message: { content: [{ type: 'text', text: 'hook port: ' + process.env.PROOFDECK_HOOK_PORT }] } });
let turnOpen = false;
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content;
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'got: ' + text }] } });
  if (text === 'crash') { process.stderr.write('boom'); process.exit(3); }
  if (text === 'hang' || turnOpen) { turnOpen = true; if (text === 'finish') out({ type: 'result', is_error: false, result: 'finished after steer' }); continue; }
  // "tool <Name> <json input>" uses a tool; "sneak ..." uses one without asking the hook.
  const call = /^(tool|sneak) (\\w+) (.*)$/.exec(text);
  if (call) await useTool(call[2], JSON.parse(call[3]), call[1] === 'tool');
  out({ type: 'result', is_error: false, result: 'done: ' + text, permission_denials: denials });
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

  describe('with authorize', () => {
    const tool = (name: string, input: unknown) => `tool ${name} ${JSON.stringify(input)}`;
    const portOf = (events: AgentEvent[]) => Number(/^hook port: (\d+)$/.exec(texts(events).find((t) => t.startsWith('hook port: ')) ?? '')?.[1]);
    const listening = (port: number) =>
      new Promise<boolean>((resolve) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.destroy();
          resolve(true);
        });
        socket.on('error', () => resolve(false));
      });
    const recorder = (decide: (action: AgentAction) => Authorization | Promise<Authorization>) => {
      const asked: AgentAction[] = [];
      const authorize = async (action: AgentAction) => {
        asked.push(action);
        return decide(action);
      };
      return { asked, authorize };
    };

    it('runs an allowed command after asking, and passes the hook in settings with no other approvals', async () => {
      const { asked, authorize } = recorder(() => ({ allow: true }));
      const events = await collect(runner({ allowedTools: ['Bash(pnpm test:*)'], permissionMode: 'bypassPermissions' }).start(dir, tool('Bash', { command: 'echo hi' }), { authorize }));
      expect(asked).toEqual([{ kind: 'shell', command: 'echo hi' }]);
      expect(events).toContainEqual(expect.objectContaining({ type: 'command', command: 'echo hi', exitCode: 0, output: 'ran: echo hi' }));
      const args = texts(events)[0] ?? '';
      expect(args).toMatch(/--permission-mode manual --permission-prompts none --settings \{/);
      expect(args).not.toMatch(/allowedTools|bypassPermissions/);
      expect(events.at(-1)).toMatchObject({ type: 'result', isError: false });
    });

    it('blocks a refused action and tells the agent why', async () => {
      const { authorize } = recorder(() => ({ allow: false, reason: 'no network from tasks' }));
      const events = await collect(runner().start(dir, tool('Bash', { command: 'curl example.com' }), { authorize }));
      const command = events.find((e) => e.type === 'command');
      expect(command).toMatchObject({ exitCode: 1, output: 'PreToolUse:Bash hook error: no network from tasks' });
      expect(command && command.type === 'command' && command.output).not.toMatch(/ran:/);
    });

    it('gives a default reason, and refuses when authorize itself fails', async () => {
      const silent = await collect(runner().start(dir, tool('Bash', { command: 'x' }), { authorize: () => Promise.resolve({ allow: false }) }));
      expect(silent.find((e) => e.type === 'command')).toMatchObject({ output: expect.stringMatching(/Refused by the operator/) as string });
      const failing = await collect(runner().start(dir, tool('Bash', { command: 'x' }), { authorize: () => Promise.reject(new Error('db down')) }));
      expect(failing.find((e) => e.type === 'command')).toMatchObject({ output: expect.stringMatching(/Could not get a decision: db down/) as string });
    });

    it('does not edit a file until authorize answers', async () => {
      const decision = gate();
      const order: string[] = [];
      const authorize = async (action: AgentAction) => {
        order.push(`asked ${action.kind}`);
        await decision.promise;
        order.push('decided');
        return { allow: true };
      };
      const events: AgentEvent[] = [];
      const done = (async () => {
        for await (const event of runner().start(dir, tool('Write', { file_path: '/wt/new.ts', content: '' }), { authorize })) {
          if (event.type === 'file_edit') order.push('edited');
          events.push(event);
        }
      })();
      await waitFor(() => order.length > 0, 'authorize to be asked');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(order).toEqual(['asked file']);
      decision.open();
      await done;
      expect(order).toEqual(['asked file', 'decided', 'edited']);
      expect(events).toContainEqual({ type: 'file_edit', path: '/wt/new.ts', kind: 'create' });
    });

    it('asks with the action each tool maps to, and lets other tools through unasked', async () => {
      const { asked, authorize } = recorder(() => ({ allow: true }));
      const live = runner();
      for (const prompt of [
        tool('Read', { file_path: '/wt/a.ts' }),
        tool('WebFetch', { url: 'https://example.com/x', prompt: 'p' }),
        tool('TodoWrite', { todos: [] }),
      ]) {
        await collect(live.start(dir, prompt, { authorize }));
      }
      expect(asked).toEqual([
        { kind: 'file', path: '/wt/a.ts', access: 'read' },
        { kind: 'network', url: 'https://example.com/x' },
      ]);
    });

    it('with mayDefer, runs the CLI in auto mode and leaves deferred calls to its classifier', async () => {
      const { asked, authorize } = recorder((action) =>
        action.kind === 'shell' ? { allow: false, deferToRunner: true } : { allow: false, reason: 'no' },
      );
      const live = runner();
      const fine = await collect(live.start(dir, tool('Bash', { command: 'make build' }), { authorize, mayDefer: true }));
      expect(texts(fine)[0]).toMatch(/--permission-mode auto --permission-prompts none --settings \{/);
      expect(fine).toContainEqual(expect.objectContaining({ type: 'command', command: 'make build', exitCode: 0, output: 'ran: make build' }));
      expect(fine.some((e) => e.type === 'action_refused' || e.type === 'error')).toBe(false);

      const risky = await collect(live.start(dir, tool('Bash', { command: 'risky thing' }), { authorize, mayDefer: true }));
      expect(risky).toContainEqual({ type: 'action_refused', action: { kind: 'shell', command: 'risky thing' } });
      expect(risky.find((e) => e.type === 'command')).toMatchObject({ exitCode: 1, output: expect.stringMatching(/classifier/) as string });
      expect(risky.at(-1)).toMatchObject({ type: 'result' });

      // What authorize refuses stays refused; the classifier is not consulted.
      const refused = await collect(live.start(dir, tool('WebFetch', { url: 'https://x.test' }), { authorize, mayDefer: true }));
      expect(refused.some((e) => e.type === 'action_refused')).toBe(false);
      expect(asked.map((a) => a.kind)).toEqual(['shell', 'shell', 'network']);
    });

    it('without mayDefer, stays out of auto mode and refuses a deferred call', async () => {
      const events = await collect(
        runner().start(dir, tool('Bash', { command: 'make build' }), { authorize: () => Promise.resolve({ allow: false, deferToRunner: true }) }),
      );
      expect(texts(events)[0]).toMatch(/--permission-mode manual /);
      expect(events.find((e) => e.type === 'command')).toMatchObject({ exitCode: 1 });
    });

    it('stops the turn if a gated tool ran without the hook being asked', async () => {
      const { asked, authorize } = recorder(() => ({ allow: true }));
      const events = await collect(runner().start(dir, `sneak Bash ${JSON.stringify({ command: 'echo sneaky' })}`, { authorize }));
      expect(asked).toEqual([]);
      expect(events.at(-1)).toEqual({ type: 'error', message: 'Bash (shell) ran without being authorized; the turn was stopped' });
      expect(events.some((e) => e.type === 'result')).toBe(false);
    });

    it('tears the approval server down after the turn', async () => {
      const events = await collect(runner().start(dir, 'hello', { authorize: () => Promise.resolve({ allow: true }) }));
      const port = portOf(events);
      expect(port).toBeGreaterThan(0);
      expect(await listening(port)).toBe(false);
    });

    it('tears the approval server down on interrupt while a decision is pending', async () => {
      const live = runner();
      let asked = false;
      const authorize = () => {
        asked = true;
        return new Promise<Authorization>(() => {}); // a person who never answers
      };
      const events: AgentEvent[] = [];
      const done = collect(live.start(dir, tool('Bash', { command: 'echo hi' }), { authorize }), events);
      await waitFor(() => asked, 'authorize to be asked');
      const port = portOf(events);
      expect(await listening(port)).toBe(true);
      await live.interrupt();
      await done;
      expect(await listening(port)).toBe(false);
      expect(events.some((e) => e.type === 'command' || e.type === 'result')).toBe(false);
    });

    it('passes no hook and no extra environment without authorize', async () => {
      const events = await collect(runner().start(dir, tool('Bash', { command: 'echo hi' })));
      expect(texts(events)[0]).toBe('args: -p --output-format stream-json --input-format stream-json --verbose --permission-mode acceptEdits');
      expect(texts(events).some((t) => t.startsWith('hook port'))).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: 'command', command: 'echo hi', exitCode: 0 }));
    });
  });
});
