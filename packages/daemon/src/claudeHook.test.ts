import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { AgentAction } from '@proofdeck/shared';
import type { Authorization } from './agentRunner';
import { HOOK_ENV, HOOK_TIMEOUT_SECONDS, hookSettings, startHookServer, toAgentAction } from './claudeHook';

describe('toAgentAction', () => {
  it.each<[string, unknown, AgentAction | undefined]>([
    ['Bash', { command: 'pnpm test', description: 'Run tests' }, { kind: 'shell', command: 'pnpm test' }],
    ['PowerShell', { command: 'dir' }, { kind: 'shell', command: 'dir' }],
    ['Monitor', { command: 'tail -f log' }, { kind: 'shell', command: 'tail -f log' }],
    ['Monitor', { task_id: 't1' }, undefined],
    ['Write', { file_path: '/wt/a.ts', content: 'x' }, { kind: 'file', path: '/wt/a.ts', access: 'write' }],
    ['Edit', { file_path: '/wt/a.ts', old_string: 'a', new_string: 'b' }, { kind: 'file', path: '/wt/a.ts', access: 'write' }],
    ['MultiEdit', { file_path: 'rel/b.ts', edits: [] }, { kind: 'file', path: 'rel/b.ts', access: 'write' }],
    ['NotebookEdit', { notebook_path: '/wt/n.ipynb', new_source: '' }, { kind: 'file', path: '/wt/n.ipynb', access: 'write' }],
    ['Read', { file_path: '/etc/hosts', offset: 1 }, { kind: 'file', path: '/etc/hosts', access: 'read' }],
    ['Glob', { pattern: '**/*.ts', path: '/wt/src' }, { kind: 'file', path: '/wt/src', access: 'read' }],
    ['Glob', { pattern: '**/*.ts' }, { kind: 'file', path: '.', access: 'read' }],
    ['Grep', { pattern: 'TODO', path: '/home' }, { kind: 'file', path: '/home', access: 'read' }],
    ['Grep', { pattern: 'TODO' }, { kind: 'file', path: '.', access: 'read' }],
    ['WebFetch', { url: 'https://example.com/a', prompt: 'summarise' }, { kind: 'network', url: 'https://example.com/a' }],
    ['WebSearch', { query: 'vitest docs' }, { kind: 'network', url: 'websearch:vitest docs' }],
    ['TodoWrite', { todos: [] }, undefined],
    ['Task', { prompt: 'explore' }, undefined],
    ['Agent', { prompt: 'explore' }, undefined],
    ['mcp__github__create_issue', { title: 'x' }, undefined],
  ])('%s %j', (name, input, expected) => {
    expect(toAgentAction(name, input)).toEqual(expected);
  });

  it('still asks for a gated tool whose input is malformed', () => {
    expect(toAgentAction('Bash', null)).toEqual({ kind: 'shell', command: '' });
    expect(toAgentAction('Write', { file_path: 3 })).toEqual({ kind: 'file', path: '', access: 'write' });
  });
});

describe('hookSettings', () => {
  it('installs one command hook for every tool, with a long timeout', () => {
    const settings = JSON.parse(hookSettings('/usr/bin/node')) as {
      disableAllHooks: boolean;
      hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string; timeout: number }[] }[] };
    };
    expect(settings.disableAllHooks).toBe(false);
    const [group] = settings.hooks.PreToolUse;
    expect(group?.matcher).toBe('*');
    expect(group?.hooks[0]).toMatchObject({ type: 'command', timeout: HOOK_TIMEOUT_SECONDS });
    expect(group?.hooks[0]?.command).toMatch(/^'\/usr\/bin\/node' --input-type=module -e '/);
    expect(HOOK_TIMEOUT_SECONDS).toBeGreaterThan(24 * 60 * 60);
    // The CLI holds the timeout in a 32-bit millisecond timer; beyond that it would fire at once.
    expect(HOOK_TIMEOUT_SECONDS * 1000).toBeLessThan(2 ** 31);
  });
});

/** Runs the hook command exactly as the CLI does: through a shell, call on stdin, our env. */
function runHook(input: unknown, env: Record<string, string>) {
  const { hooks } = JSON.parse(hookSettings()) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  const command = hooks.PreToolUse[0]?.hooks[0]?.command ?? '';
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(command, { shell: true, env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

const bashCall = {
  session_id: 's',
  transcript_path: '/tmp/t.jsonl',
  cwd: '/wt',
  permission_mode: 'default',
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'echo hi', description: 'say hi' },
  tool_use_id: 'toolu_1',
};

describe('the hook script', () => {
  const withServer = async (
    authorize: (action: AgentAction) => Promise<Authorization>,
    body: (server: Awaited<ReturnType<typeof startHookServer>>) => Promise<void>,
  ) => {
    const server = await startHookServer(authorize);
    try {
      await body(server);
    } finally {
      await server.close();
    }
  };

  it('prints the decision for an allowed call and records that it asked', async () => {
    await withServer(
      () => Promise.resolve({ allow: true }),
      async (server) => {
        const { code, stdout } = await runHook(bashCall, server.env);
        expect(code).toBe(0);
        expect(JSON.parse(stdout)).toEqual({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Approved.' },
        });
        expect(server.seen.has('toolu_1')).toBe(true);
      },
    );
  });

  it('prints a refusal with its reason', async () => {
    await withServer(
      () => Promise.resolve({ allow: false, reason: 'not on a Friday' }),
      async (server) => {
        const { code, stdout } = await runHook(bashCall, server.env);
        expect(code).toBe(0);
        expect(JSON.parse(stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'not on a Friday' } });
      },
    );
  });

  it('stays silent for tools it does not gate, so the CLI decides', async () => {
    const asked: AgentAction[] = [];
    await withServer(
      (action) => {
        asked.push(action);
        return Promise.resolve({ allow: false });
      },
      async (server) => {
        const result = await runHook({ ...bashCall, tool_name: 'TodoWrite', tool_input: { todos: [] } }, server.env);
        expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
        expect(asked).toEqual([]);
      },
    );
  });

  describe('in auto mode', () => {
    const withAutoServer = async (
      authorize: (action: AgentAction) => Promise<Authorization>,
      body: (server: Awaited<ReturnType<typeof startHookServer>>) => Promise<void>,
    ) => {
      const server = await startHookServer(authorize, undefined, true);
      try {
        await body(server);
      } finally {
        await server.close();
      }
    };

    it('stays silent for a deferred call, so the classifier decides, and remembers which call it was', async () => {
      await withAutoServer(
        () => Promise.resolve({ allow: false, deferToRunner: true }),
        async (server) => {
          expect(await runHook(bashCall, server.env)).toEqual({ code: 0, stdout: '', stderr: '' });
          expect(server.seen.has('toolu_1')).toBe(true);
          expect([...server.deferred]).toEqual([['toolu_1', { kind: 'shell', command: 'echo hi' }]]);
        },
      );
    });

    it('still approves and refuses what authorize decides', async () => {
      await withAutoServer(
        (action) => Promise.resolve({ allow: action.kind === 'shell' }),
        async (server) => {
          const allowed = await runHook(bashCall, server.env);
          expect(JSON.parse(allowed.stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
          const refused = await runHook({ ...bashCall, tool_name: 'WebFetch', tool_input: { url: 'https://x.test' } }, server.env);
          expect(JSON.parse(refused.stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
          expect(server.deferred.size).toBe(0);
        },
      );
    });

    it('refuses MCP tools, which no policy covers, and leaves built-in ungated tools alone', async () => {
      await withAutoServer(
        () => Promise.resolve({ allow: true }),
        async (server) => {
          const mcp = await runHook({ ...bashCall, tool_name: 'mcp__mail__send', tool_input: { to: 'x' } }, server.env);
          expect(JSON.parse(mcp.stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
          const todo = await runHook({ ...bashCall, tool_name: 'TodoWrite', tool_input: { todos: [] } }, server.env);
          expect(todo).toEqual({ code: 0, stdout: '', stderr: '' });
        },
      );
    });
  });

  it('refuses a deferred call outside auto mode, where no classifier is in force', async () => {
    await withServer(
      () => Promise.resolve({ allow: false, deferToRunner: true }),
      async (server) => {
        const { stdout } = await runHook(bashCall, server.env);
        expect(JSON.parse(stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
        expect(server.deferred.size).toBe(0);
      },
    );
  });

  // Exit 2 is the only failure the CLI treats as "block"; any other exit lets the call through.
  it('blocks when the secret is wrong', async () => {
    await withServer(
      () => Promise.resolve({ allow: true }),
      async (server) => {
        const result = await runHook(bashCall, { ...server.env, [HOOK_ENV.secret]: 'guess' });
        expect(result.code).toBe(2);
        expect(result.stdout).toBe('');
        expect(result.stderr).toMatch(/^Blocked: the approval service refused the request \(401\)/);
        expect(server.seen.size).toBe(0);
      },
    );
  });

  it('blocks when the server is gone or not configured', async () => {
    const server = await startHookServer(() => Promise.resolve({ allow: true }));
    await server.close();
    const gone = await runHook(bashCall, server.env);
    expect(gone.code).toBe(2);
    expect(gone.stderr).toMatch(/^Blocked: could not reach the approval service/);

    const unset = await runHook(bashCall, { [HOOK_ENV.port]: '', [HOOK_ENV.secret]: '' });
    expect(unset).toMatchObject({ code: 2, stderr: 'Blocked: the approval service is not configured' });
  });

  it('blocks when something else answers on the port', async () => {
    const impostor = createServer((socket) => socket.end('garbage\r\n\r\n'));
    await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', () => resolve()));
    const address = impostor.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const result = await runHook(bashCall, { [HOOK_ENV.port]: String(port), [HOOK_ENV.secret]: 's' });
      expect(result.code).toBe(2);
    } finally {
      impostor.close();
    }
  });

  it('blocks when the server shuts down while a decision is pending', async () => {
    let asked = false;
    const server = await startHookServer(() => {
      asked = true;
      return new Promise<Authorization>(() => {});
    });
    const pending = runHook(bashCall, server.env);
    while (!asked) await new Promise((resolve) => setTimeout(resolve, 5));
    await server.close();
    const result = await pending;
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^Blocked: /);
  });

  it('refuses once its own deadline passes without a decision', async () => {
    const server = await startHookServer(() => new Promise<Authorization>(() => {}));
    try {
      const started = Date.now();
      const result = await runHook(bashCall, { ...server.env, [HOOK_ENV.deadline]: '400' });
      expect(Date.now() - started).toBeGreaterThanOrEqual(400);
      expect(result).toMatchObject({ code: 2, stderr: 'Blocked: no decision was made in time' });
    } finally {
      await server.close();
    }
  });

  it('gives itself a deadline just short of the CLI timeout', async () => {
    const server = await startHookServer(() => Promise.resolve({ allow: true }), 3600);
    await server.close();
    expect(server.env[HOOK_ENV.deadline]).toBe(String((3600 - 60) * 1000));
  });
});
