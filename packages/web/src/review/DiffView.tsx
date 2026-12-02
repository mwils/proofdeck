import { DiffEditor, loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import { useEffect, useState } from 'react';
import type { FileDiff } from '@proofdeck/shared';
import { api } from '../api';

// Monaco is bundled with the app rather than fetched from a CDN at runtime.
// This module is loaded lazily, on the first diff a reviewer opens.
self.MonacoEnvironment = {
  getWorker(_id, label) {
    if (label === 'json') return new jsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
    if (label === 'typescript' || label === 'javascript') return new tsWorker();
    return new editorWorker();
  },
};
loader.config({ monaco });

function languageFor(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  const match = monaco.languages
    .getLanguages()
    .find((language) => language.extensions?.includes(extension) || language.filenames?.some((f) => f.toLowerCase() === name));
  return match?.id ?? 'plaintext';
}

const LINE_HEIGHT = 19;
const lines = (text: string) => text.split('\n').length;

export default function DiffView({ changeId, path }: { changeId: string; path: string }) {
  const [diff, setDiff] = useState<FileDiff>();
  const [error, setError] = useState<string>();
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;

  useEffect(() => {
    let cancelled = false;
    api.diff(changeId, path).then(
      (result) => !cancelled && setDiff(result),
      (cause: unknown) => !cancelled && setError(cause instanceof Error ? cause.message : 'Could not load the diff'),
    );
    return () => {
      cancelled = true;
    };
  }, [changeId, path]);

  if (error) return <p className="note warn">{error}</p>;
  if (!diff) return <p className="muted">Loading diff…</p>;
  if (diff.unreadable) return <p className="muted">This file is binary or too large to show as a diff.</p>;

  const height = Math.min(520, Math.max(120, (Math.max(lines(diff.original), lines(diff.modified)) + 1) * LINE_HEIGHT));
  return (
    <DiffEditor
      height={height}
      language={languageFor(path)}
      original={diff.original}
      modified={diff.modified}
      theme={dark ? 'vs-dark' : 'vs'}
      // Models are disposed by the wrapper before the editor resets; keeping them avoids a Monaco teardown error.
      keepCurrentOriginalModel
      keepCurrentModifiedModel
      options={{
        readOnly: true,
        // One-sided changes (a new or deleted file) read better as a single column.
        renderSideBySide: diff.original !== '' && diff.modified !== '',
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        automaticLayout: true,
        renderOverviewRuler: false,
        hideUnchangedRegions: { enabled: true },
        fontSize: 12.5,
      }}
    />
  );
}
