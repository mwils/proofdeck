import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadDaemonConfig } from './daemonConfig';

const dir = mkdtempSync(join(tmpdir(), 'proofdeck-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const write = (name: string, content: unknown) => {
  const path = join(dir, name);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};

describe('loadDaemonConfig', () => {
  it('has the GitHub connector off by default', () => {
    expect(loadDaemonConfig(join(dir, 'missing.json'))).toEqual({
      github: { repos: [], pollSeconds: 60, logins: {} },
      error: null,
    });
  });

  it('reads repos, the poll interval, and the actor-to-login mapping', () => {
    const path = write('ok.json', { github: { repos: ['acme/shop'], pollSeconds: 30, logins: { 'user:abc': 'octocat' } } });
    expect(loadDaemonConfig(path)).toEqual({
      github: { repos: ['acme/shop'], pollSeconds: 30, logins: { 'user:abc': 'octocat' } },
      error: null,
    });
  });

  it('fills in what is left out', () => {
    expect(loadDaemonConfig(write('partial.json', { github: { repos: ['acme/shop'] } })).github).toEqual({
      repos: ['acme/shop'],
      pollSeconds: 60,
      logins: {},
    });
  });

  it.each([
    ['a repo that is not owner/name', { github: { repos: ['shop'] } }],
    ['a repo name that climbs out of the mirror directory', { github: { repos: ['../etc'] } }],
    ['a poll interval short enough to hammer the API', { github: { pollSeconds: 1 } }],
    ['text that is not JSON', '{ nope'],
  ])('falls back to defaults and says why for %s', (_, content) => {
    const loaded = loadDaemonConfig(write('bad.json', content));
    expect(loaded.github.repos).toEqual([]);
    expect(loaded.error).toMatch(/bad\.json is invalid/);
  });
});
