import { describe, expect, it } from 'vitest';
import { findTestsFor, isTestFile, scoreFiles, type FileChange } from './index';

const change = (path: string, over: Partial<FileChange> = {}): FileChange => ({
  path,
  status: 'modified',
  additions: 5,
  deletions: 0,
  binary: false,
  ...over,
});

const score = (changes: FileChange[], repoPaths: string[] = []) =>
  scoreFiles(changes, [...repoPaths, ...changes.map((c) => c.path)]);
const one = (c: FileChange, repoPaths: string[] = []) => score([c], repoPaths)[0]!;
const labels = (c: FileChange, repoPaths: string[] = []) => one(c, repoPaths).reasons.map((r) => r.label);

describe('path patterns', () => {
  it.each([
    ['src/auth/session.ts', 'Authentication or security code'],
    ['lib/password_reset.py', 'Authentication or security code'],
    ['app/oauth-callback.ts', 'Authentication or security code'],
    ['db/migrations/0042_add_users.sql', 'Database migration or schema'],
    ['prisma/schema.prisma', 'Database migration or schema'],
    ['.github/workflows/ci.yml', 'CI, build or deploy pipeline'],
    ['Dockerfile', 'CI, build or deploy pipeline'],
    ['infra/main.tf', 'CI, build or deploy pipeline'],
    ['package.json', 'Dependency manifest'],
    ['services/api/go.mod', 'Dependency manifest'],
    ['vite.config.ts', 'Configuration'],
    ['.env.production', 'Configuration'],
    ['tsconfig.base.json', 'Configuration'],
    ['pnpm-lock.yaml', 'Lockfile (generated)'],
  ])('%s is flagged as %s', (path, label) => {
    expect(labels(change(path))).toContain(label);
  });

  it.each(['src/author.ts', 'src/tokenizer/lex.ts', 'docs/schema-overview.md', 'src/render.ts', 'docs/sessions.md', 'assets/login.png'])(
    '%s matches no path rule',
    (path) => {
      expect(one(change(path)).reasons.filter((r) => r.factor === 'path')).toEqual([]);
    },
  );

  it('adds up every rule that matches', () => {
    const file = one(change('.github/workflows/deploy-auth.yml'));
    expect(file.reasons.filter((r) => r.factor === 'path').map((r) => r.points)).toEqual([45, 35, 25]);
    expect(file.score).toBe(100);
  });
});

describe('tests', () => {
  it('recognises test files across conventions', () => {
    for (const path of ['src/a.test.ts', 'src/__tests__/a.ts', 'tests/test_a.py', 'pkg/a_test.go', 'spec/a_spec.rb', 'e2e/login.ts'])
      expect(isTestFile(path), path).toBe(true);
    for (const path of ['src/a.ts', 'src/testing.ts', 'src/contest/a.ts', 'latest.py'])
      expect(isTestFile(path), path).toBe(false);
  });

  it('finds tests by name, and by directory for generic names', () => {
    const repo = ['src/cart.ts', 'src/cart.test.ts', 'tests/test_cart.py', 'src/a/index.ts', 'src/a/index.test.ts', 'src/b/index.ts'];
    expect(findTestsFor('src/cart.ts', repo)).toEqual(['src/cart.test.ts', 'tests/test_cart.py']);
    expect(findTestsFor('src/a/index.ts', repo)).toEqual(['src/a/index.test.ts']);
    expect(findTestsFor('src/b/index.ts', repo)).toEqual([]);
  });

  it('scores code by whether a test changed with it', () => {
    const withTest = score([change('src/cart.ts'), change('src/cart.test.ts')]);
    expect(withTest.find((f) => f.path === 'src/cart.ts')!.reasons).toContainEqual({
      factor: 'tests',
      label: 'Test changed with it: src/cart.test.ts',
      points: 0,
    });

    expect(one(change('src/cart.ts'), ['src/cart.test.ts']).reasons).toContainEqual({
      factor: 'tests',
      label: 'Has a test this change did not touch: src/cart.test.ts',
      points: 10,
    });

    expect(one(change('src/cart.ts')).reasons).toContainEqual({
      factor: 'tests',
      label: 'No test file found for this code',
      points: 20,
    });
  });

  it('does not ask for tests on docs, config or deleted code', () => {
    for (const c of [change('README.md'), change('package.json'), change('src/old.ts', { status: 'deleted' })])
      expect(one(c).reasons.filter((r) => r.factor === 'tests'), c.path).toEqual([]);
  });

  it('treats weakened or deleted tests as risk', () => {
    expect(one(change('src/cart.test.ts', { additions: 2, deletions: 30 })).reasons).toContainEqual({
      factor: 'tests',
      label: 'Test file lost more lines than it gained',
      points: 15,
    });
    expect(one(change('src/cart.test.ts', { status: 'deleted', additions: 0, deletions: 80 })).reasons).toContainEqual({
      factor: 'tests',
      label: 'Test file deleted',
      points: 30,
    });
    expect(one(change('src/cart.test.ts', { additions: 30 })).score).toBe(5);
  });
});

describe('size', () => {
  it.each([
    [10, 0],
    [11, 5],
    [50, 5],
    [51, 10],
    [200, 10],
    [201, 20],
    [500, 20],
    [501, 30],
  ])('%i lines changed scores %i', (lines, points) => {
    const reasons = one(change('README.md', { additions: lines - 1, deletions: 1 })).reasons;
    expect(reasons).toEqual([{ factor: 'size', label: `${lines} lines changed`, points }]);
  });

  it('flags binary files instead of counting lines', () => {
    expect(one(change('logo.png', { binary: true, additions: 0 })).reasons).toEqual([
      { factor: 'size', label: 'Binary file: the diff cannot be read', points: 10 },
    ]);
  });
});

describe('scoreFiles', () => {
  it('orders highest risk first and assigns levels at the thresholds', () => {
    const files = score(
      [
        change('README.md', { additions: 3 }),
        change('src/cart.ts', { additions: 120 }),
        change('src/cart.test.ts', { additions: 40 }),
        change('src/auth/login.ts', { additions: 30 }),
        change('package.json', { additions: 2 }),
        change('src/report.ts', { additions: 300 }),
      ],
    );
    expect(files.map((f) => [f.path, f.score, f.level])).toEqual([
      ['src/auth/login.ts', 70, 'high'], // 45 auth + 20 no test + 5 size
      ['src/report.ts', 40, 'medium'], // 20 no test + 20 size
      ['package.json', 30, 'medium'], // 30 manifest
      ['src/cart.ts', 10, 'low'], // test changed with it, 10 size
      ['src/cart.test.ts', 5, 'low'],
      ['README.md', 0, 'low'],
    ]);
  });

  it('explains every point: reasons always sum to the score', () => {
    const files = score([
      change('src/auth/login.ts', { additions: 600 }),
      change('db/migrations/1.sql', { additions: 12 }),
      change('src/x.ts', { status: 'deleted', additions: 0, deletions: 40 }),
    ]);
    for (const file of files) {
      const sum = file.reasons.reduce((total, reason) => total + reason.points, 0);
      expect(file.score, file.path).toBe(Math.min(100, sum));
    }
    expect(files.find((f) => f.path === 'src/x.ts')!.reasons).toContainEqual({
      factor: 'change',
      label: 'File deleted',
      points: 5,
    });
  });
});
