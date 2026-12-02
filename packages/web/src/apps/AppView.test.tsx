// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fold, type Event } from '@proofdeck/shared';
import { AppView, type AppActions } from './AppView';
import { AppsView } from './AppsView';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const ts = '2026-12-01T10:00:00.000Z';
const hash = 'a'.repeat(64);
const published = (seq: number, version: number): Event => ({
  seq,
  ts,
  type: 'AppVersionPublished',
  appId: 'app1',
  version,
  bundleHash: hash,
  entry: 'index.html',
  files: ['index.html'],
});
const state = fold([
  { seq: 1, ts, type: 'AppCreated', appId: 'app1', name: 'Triage board', prompt: 'A kanban of my PRs' },
  published(2, 1),
  published(3, 2),
  { seq: 4, ts, type: 'AppCreated', appId: 'old', name: 'Old tool' },
  { seq: 5, ts, type: 'AppArchived', appId: 'old' },
]);

const ok = { ok: true } as const;

function actions(): AppActions {
  return {
    activateApp: vi.fn(() => Promise.resolve(ok)),
    renameApp: vi.fn(() => Promise.resolve(ok)),
    archiveApp: vi.fn(() => Promise.resolve(ok)),
    restoreApp: vi.fn(() => Promise.resolve(ok)),
    review: vi.fn(),
    diff: vi.fn(),
    readRepoFile: vi.fn(),
  };
}

const view = (overrides: Partial<Parameters<typeof AppView>[0]> = {}) =>
  render(
    <AppView
      app={state.apps.app1!}
      repos={['/new', '/old']}
      getState={() => state}
      onEvent={() => () => undefined}
      actions={actions()}
      {...overrides}
    />,
  );

describe('AppView', () => {
  it('runs the active version in a sandboxed frame without same-origin access', () => {
    view();
    const frame = screen.getByTitle('Triage board');
    expect(frame.getAttribute('src')).toBe('/apps/app1/v/2/');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('tries an older version, and makes it active on request', async () => {
    const act = actions();
    view({ actions: act });
    fireEvent.change(screen.getByLabelText('Version'), { target: { value: '1' } });
    expect(screen.getByTitle('Triage board').getAttribute('src')).toBe('/apps/app1/v/1/');
    fireEvent.click(screen.getByRole('button', { name: 'Make v1 active' }));
    await waitFor(() => expect(act.activateApp).toHaveBeenCalledWith('app1', 1));
  });

  it('defaults to the most recent repository and remembers the pick per app', () => {
    view();
    const picker = screen.getByLabelText<HTMLSelectElement>('Repository');
    expect(picker.value).toBe('/new');
    fireEvent.change(picker, { target: { value: '/old' } });
    cleanup();
    view();
    expect(screen.getByLabelText<HTMLSelectElement>('Repository').value).toBe('/old');
  });

  it('shows a failed command', async () => {
    const act = actions();
    act.archiveApp = vi.fn(() => Promise.reject(new Error('No such app')));
    view({ actions: act });
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'No such app');
  });
});

describe('AppsView', () => {
  it('lists apps, with archived ones apart', () => {
    render(<AppsView apps={state.apps} />);
    expect(screen.getByRole('list', { name: 'Apps' }).textContent).toContain('Triage board');
    expect(screen.getByRole('list', { name: 'Apps' }).textContent).toContain('v2 of 2');
    expect(screen.getByRole('list', { name: 'Archived apps' }).textContent).toContain('Old tool');
  });

  it('explains how to add the first app', () => {
    render(<AppsView apps={{}} />);
    expect(screen.getByText(/app:install/)).toBeTruthy();
  });
});
