import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBundle } from './installApp';

describe('readBundle', () => {
  let root: string;
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'proofdeck-app-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('reads every file with forward-slash paths, skipping dotfiles and node_modules', () => {
    write('index.html', '<p>hi</p>');
    write('js/app.js', 'x');
    write('.env', 'SECRET=1');
    write('node_modules/dep/index.js', 'y');
    expect(readBundle(root)).toEqual({ 'index.html': '<p>hi</p>', 'js/app.js': 'x' });
  });

  it('refuses binary files and names a bundle cannot hold', () => {
    write('logo.png', Buffer.from([0x89, 0x00, 0x01]));
    expect(() => readBundle(root)).toThrow('logo.png: binary files are not supported yet');
    rmSync(join(root, 'logo.png'));
    write('a:b.txt', 'x');
    expect(() => readBundle(root)).toThrow('a:b.txt: not a name an app file can have');
  });
});
