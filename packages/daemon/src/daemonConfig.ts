import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * The daemon's own settings, in $PROOFDECK_HOME/config.json (not in any repo):
 *
 *   {
 *     "github": {
 *       "repos": ["acme/shop", "acme/billing"],
 *       "pollSeconds": 60,
 *       "logins": { "user:0e38e0cd-…": "octocat" }
 *     }
 *   }
 *
 * `logins` maps a Proofdeck actor id (shown by GET /identity) to that
 * person's GitHub login. The token is never kept here: it comes from the
 * environment or from `gh auth token`.
 */
export const DaemonConfigSchema = z.object({
  github: z
    .object({
      repos: z
        .array(
          z
            .string()
            .regex(/^[\w.-]+\/[\w.-]+$/, 'expected "owner/name"')
            .refine((repo) => !repo.split('/').some((part) => /^\.+$/.test(part)), 'expected "owner/name"'),
        )
        .default([]),
      pollSeconds: z.number().min(5).default(60),
      logins: z.record(z.string(), z.string().min(1)).default({}),
    })
    .default({ repos: [], pollSeconds: 60, logins: {} }),
});
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

export interface LoadedDaemonConfig extends DaemonConfig {
  /** Set when the file exists but could not be used; defaults are in force. */
  error: string | null;
}

export function loadDaemonConfig(path: string): LoadedDaemonConfig {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return { ...DaemonConfigSchema.parse({}), error: null };
  }
  try {
    return { ...DaemonConfigSchema.parse(JSON.parse(raw)), error: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...DaemonConfigSchema.parse({}), error: `${path} is invalid: ${detail}` };
  }
}
