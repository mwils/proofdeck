import { describe, expect, it } from 'vitest';
import { resolveGitHubToken } from './token';

const gh = (token: string) => () => Promise.resolve(token);
const noGh = () => Promise.reject(new Error('spawn gh ENOENT'));

describe('resolveGitHubToken', () => {
  it('prefers PROOFDECK_GITHUB_TOKEN, then GITHUB_TOKEN, then gh', async () => {
    expect(await resolveGitHubToken({ PROOFDECK_GITHUB_TOKEN: 'a', GITHUB_TOKEN: 'b' }, gh('c'))).toBe('a');
    expect(await resolveGitHubToken({ GITHUB_TOKEN: 'b' }, gh('c'))).toBe('b');
    expect(await resolveGitHubToken({}, gh('c\n'))).toBe('c');
  });

  it('skips blank variables', async () => {
    expect(await resolveGitHubToken({ PROOFDECK_GITHUB_TOKEN: ' ', GITHUB_TOKEN: '' }, gh('c'))).toBe('c');
  });

  it('is null when gh is missing, fails, or prints nothing', async () => {
    expect(await resolveGitHubToken({}, noGh)).toBeNull();
    expect(await resolveGitHubToken({}, gh('  \n'))).toBeNull();
  });

  it('does not run gh when the environment has a token', async () => {
    let ran = false;
    const spy = () => {
      ran = true;
      return Promise.resolve('x');
    };
    await resolveGitHubToken({ GITHUB_TOKEN: 'b' }, spy);
    expect(ran).toBe(false);
  });
});
