import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { APPS_PATH, AppFilePathSchema, MAX_APP_FILE_BYTES, appPath, type AppFiles } from '@proofdeck/shared';

/*
 * Install a folder as a proofdeck app, or as a new version of one, through
 * the running daemon:
 *
 *   pnpm --filter @proofdeck/daemon app:install <dir> [--name "Triage board"] [--app <appId>] [--entry index.html]
 *
 * Every file under <dir> is sent, except dotfiles and node_modules. Text
 * files only for now.
 */

const SKIP = new Set(['node_modules']);

/** Every file under `root`, keyed by its bundle path. Throws on anything a bundle cannot hold. */
export function readBundle(root: string): AppFiles {
  const files: AppFiles = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.') || SKIP.has(name)) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      const path = relative(root, full).split(sep).join('/');
      if (!AppFilePathSchema.safeParse(path).success) throw new Error(`${path}: not a name an app file can have`);
      const bytes = readFileSync(full);
      if (bytes.length > MAX_APP_FILE_BYTES) throw new Error(`${path}: larger than ${MAX_APP_FILE_BYTES} bytes`);
      if (bytes.includes(0)) throw new Error(`${path}: binary files are not supported yet`);
      files[path] = bytes.toString('utf8');
    }
  };
  walk(root);
  return files;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { name: { type: 'string' }, app: { type: 'string' }, entry: { type: 'string' } },
  });
  const [dir] = positionals;
  if (!dir) throw new Error('usage: app:install <dir> [--name NAME] [--app APP_ID] [--entry index.html]');
  // pnpm --filter runs this in the package directory; paths are meant from where the command was typed.
  const root = resolve(process.env.INIT_CWD ?? process.cwd(), dir);
  const files = readBundle(root);
  const entry = values.entry ?? 'index.html';
  const base = `http://127.0.0.1:${process.env.PROOFDECK_PORT ?? 4317}`;

  const [path, body] = values.app
    ? [appPath(values.app, 'versions'), { files, entry }]
    : [APPS_PATH, { name: values.name ?? basename(root), files, entry }];
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error(`Could not reach the daemon at ${base}. Is \`pnpm dev\` running?`);
  });
  const json = (await response.json().catch(() => ({}))) as { error?: string; appId?: string; version?: number };
  if (!response.ok) throw new Error(json.error ?? `The daemon answered ${response.status}`);
  const appId = values.app ?? json.appId;
  console.log(`Installed ${Object.keys(files).length} files as version ${json.version} of app ${appId}.`);
  console.log(`Open it at http://localhost:5173/#/app/${appId}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
