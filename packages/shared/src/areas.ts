import { z } from 'zod';
import { matchesPathGlob } from './policy';

/*
 * Area mapping: a repo names its system areas ("auth", "billing", "ci") and
 * says which paths belong to each. Everything the console records about a
 * file is tagged with its area, so understanding can be tracked per area
 * rather than per file.
 *
 * In .proofdeck/config.json:
 *
 *   "areas": {
 *     "auth":    ["src/auth/**", "src/middleware/session.ts"],
 *     "billing": ["src/billing/**"],
 *     "ci":      [".github/**"]
 *   }
 *
 * Globs follow the policy file's rules (`**` crosses directories, `*` does
 * not). Areas are tried in the order written and the first match wins.
 */

export const UNMAPPED_AREA = 'unmapped';

export const AreaMapSchema = z.record(z.string().min(1), z.array(z.string().min(1)));
export type AreaMap = z.infer<typeof AreaMapSchema>;

/** The area a repo-relative path belongs to, or "unmapped". */
export function areaFor(path: string, areas: AreaMap): string {
  for (const [name, globs] of Object.entries(areas)) {
    if (globs.some((glob) => matchesPathGlob(glob, path))) return name;
  }
  return UNMAPPED_AREA;
}
