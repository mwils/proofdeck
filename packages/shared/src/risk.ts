import { z } from 'zod';

/*
 * Risk scoring for changed files. Deliberately simple and explicit: every
 * point a file gets comes with a reason the reviewer can read, and the whole
 * model is the tables and thresholds in this file.
 *
 *   score = path points + test points + size points + change points (max 100)
 *   level = high at 50+, medium at 25+, otherwise low
 */

export const FileChangeSchema = z.object({
  path: z.string().min(1),
  status: z.enum(['added', 'modified', 'deleted']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  binary: z.boolean(),
});
export type FileChange = z.infer<typeof FileChangeSchema>;

export const RiskLevelSchema = z.enum(['high', 'medium', 'low']);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const RiskReasonSchema = z.object({
  factor: z.enum(['path', 'tests', 'size', 'change']),
  label: z.string(),
  points: z.number().int(),
});
export type RiskReason = z.infer<typeof RiskReasonSchema>;

export const ScoredFileSchema = FileChangeSchema.extend({
  score: z.number().int().min(0).max(100),
  level: RiskLevelSchema,
  reasons: z.array(RiskReasonSchema),
});
export type ScoredFile = z.infer<typeof ScoredFileSchema>;

export const RISK_THRESHOLDS = { high: 50, medium: 25 } as const;

interface PathRule {
  id: string;
  label: string;
  points: number;
  pattern: RegExp;
  /** The rule is about executable behaviour, so prose and images that merely mention the topic are exempt. */
  codeOnly?: boolean;
}

/** Every rule that matches contributes. Order is display order only. */
export const PATH_RULES: readonly PathRule[] = [
  {
    id: 'auth',
    label: 'Authentication or security code',
    points: 45,
    codeOnly: true,
    pattern:
      /(^|[/._-])(auth|authn|authz|login|logout|signin|signup|sessions?|passwords?|permissions?|rbac|acl|oauth|sso|jwt|tokens?|secrets?|crypto|security|credentials?)([/._-]|$)/i,
  },
  {
    id: 'migration',
    label: 'Database migration or schema',
    points: 45,
    pattern: /(^|\/)(migrations?|migrate)\/|(^|[/._-])schema\.(sql|prisma|rb|graphql)$|\.sql$/i,
  },
  {
    id: 'ci',
    label: 'CI, build or deploy pipeline',
    points: 35,
    pattern:
      /^\.github\/|^\.gitlab-ci\.yml$|^\.circleci\/|(^|\/)Jenkinsfile$|(^|\/)Dockerfile[^/]*$|(^|\/)docker-compose[^/]*\.ya?ml$|\.tf$|(^|\/)(k8s|kubernetes|helm|deploy|infra)\//i,
  },
  {
    id: 'deps',
    label: 'Dependency manifest',
    points: 30,
    pattern:
      /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(\.kts)?)$/,
  },
  {
    id: 'config',
    label: 'Configuration',
    points: 25,
    pattern:
      /(^|\/)\.env[^/]*$|(^|\/)[^/]*\.config\.[cm]?[jt]s$|(^|\/)tsconfig[^/]*\.json$|(^|\/)config\/|(^|\/)\.proofdeck\/|(^|\/)[^/]*\.(ya?ml|toml|ini)$|(^|\/)(Makefile|\.npmrc|\.eslintrc[^/]*)$/i,
  },
  {
    id: 'lockfile',
    label: 'Lockfile (generated)',
    points: 5,
    pattern: /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|poetry\.lock)$/,
  },
];

/** Lines changed (added + deleted), upper bound inclusive. */
export const SIZE_BANDS: readonly { upTo: number; points: number }[] = [
  { upTo: 10, points: 0 },
  { upTo: 50, points: 5 },
  { upTo: 200, points: 10 },
  { upTo: 500, points: 20 },
  { upTo: Infinity, points: 30 },
];

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'rb', 'java', 'kt', 'swift',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'php', 'scala', 'sh', 'vue', 'svelte',
]);

/** Stems too common to match a test by name alone; these also need a shared directory. */
const GENERIC_STEMS = new Set(['index', 'main', 'utils', 'util', 'types', 'mod', 'lib', 'helpers']);

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const dirname = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const extension = (path: string) => {
  const name = basename(path);
  return name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
};

export function isTestFile(path: string): boolean {
  return (
    /(^|\/)(__tests__|tests?|specs?|e2e)\//i.test(path) ||
    /\.(test|spec|e2e)\.[a-z]+$/i.test(path) ||
    /(^|\/)test_[^/]+\.py$/.test(path) ||
    /_test\.(go|py|rb)$/.test(path)
  );
}

const DOC_EXTENSIONS = new Set(['md', 'mdx', 'txt', 'rst', 'adoc', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'pdf']);

const isCode = (path: string) => CODE_EXTENSIONS.has(extension(path));
const isDoc = (path: string) => DOC_EXTENSIONS.has(extension(path));

/** `src/auth/login.test.ts`, `tests/test_login.py`, `login_test.go` and `login.ts` all stem to `login`. */
function stem(path: string): string {
  return basename(path)
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/\.(test|spec|e2e)$/i, '')
    .replace(/^test_/, '')
    .replace(/_test$/, '');
}

/** Test files in the repo that look like they exercise `path`, by naming convention. */
export function findTestsFor(path: string, repoPaths: readonly string[]): string[] {
  const target = stem(path);
  const dir = dirname(path);
  return repoPaths.filter((candidate) => {
    if (!isTestFile(candidate) || stem(candidate) !== target) return false;
    if (!GENERIC_STEMS.has(target)) return true;
    const candidateDir = dirname(candidate);
    return candidateDir === dir || candidateDir === `${dir}/__tests__`;
  });
}

function levelFor(score: number): RiskLevel {
  if (score >= RISK_THRESHOLDS.high) return 'high';
  if (score >= RISK_THRESHOLDS.medium) return 'medium';
  return 'low';
}

function scoreFile(
  change: FileChange,
  changedPaths: ReadonlySet<string>,
  repoPaths: readonly string[],
): ScoredFile {
  const reasons: RiskReason[] = [];
  const add = (factor: RiskReason['factor'], label: string, points: number) =>
    reasons.push({ factor, label, points });

  // 1. Path patterns.
  const doc = isDoc(change.path);
  const matched = PATH_RULES.filter((rule) => rule.pattern.test(change.path) && !(rule.codeOnly && doc));
  for (const rule of matched) add('path', rule.label, rule.points);

  // 2. Tests. Only asked of code, and not of files a path rule already explains.
  const test = isTestFile(change.path);
  if (test) {
    if (change.status === 'deleted') add('tests', 'Test file deleted', 30);
    else if (change.deletions > change.additions)
      add('tests', 'Test file lost more lines than it gained', 15);
    else add('tests', 'Test file', 0);
  } else if (isCode(change.path) && change.status !== 'deleted') {
    const tests = findTestsFor(change.path, repoPaths);
    const touched = tests.filter((path) => changedPaths.has(path));
    if (touched.length > 0) add('tests', `Test changed with it: ${touched[0]}`, 0);
    else if (tests.length > 0) add('tests', `Has a test this change did not touch: ${tests[0]}`, 10);
    else add('tests', 'No test file found for this code', 20);
  }

  // 3. Size.
  if (change.binary) {
    add('size', 'Binary file: the diff cannot be read', 10);
  } else {
    const lines = change.additions + change.deletions;
    const band = SIZE_BANDS.find((candidate) => lines <= candidate.upTo)!;
    add('size', `${lines} ${lines === 1 ? 'line' : 'lines'} changed`, band.points);
  }

  // 4. Kind of change.
  if (change.status === 'deleted' && !test) add('change', 'File deleted', 5);

  const score = Math.min(100, reasons.reduce((sum, reason) => sum + reason.points, 0));
  return { ...change, score, level: levelFor(score), reasons };
}

/**
 * Score every changed file and return them highest risk first.
 * `repoPaths` is every file in the repo after the change, used to find tests.
 */
export function scoreFiles(changes: readonly FileChange[], repoPaths: readonly string[]): ScoredFile[] {
  const changedPaths = new Set(changes.map((change) => change.path));
  return changes
    .map((change) => scoreFile(change, changedPaths, repoPaths))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}
