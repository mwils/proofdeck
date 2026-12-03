// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appBuilds, fold, type Event } from '@proofdeck/shared';
import { AppView, type AppActions } from './AppView';
import { AppsView, type StarterSource } from './AppsView';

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
    refineApp: vi.fn(() => Promise.resolve({ taskId: 't9' })),
    appCommand: vi.fn(),
    appStorage: vi.fn(),
    appFetch: vi.fn(),
    appComplete: vi.fn(),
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

describe('AppView builds', () => {
  const built = fold([
    { seq: 1, ts, type: 'AppCreated', appId: 'b', name: 'Board', prompt: 'A board' },
    { seq: 2, ts, type: 'TaskCreated', taskId: 't1', title: 'A board', repoPath: '/ws/b', forApp: 'b' },
    { seq: 3, ts, type: 'TaskStatusChanged', taskId: 't1', status: 'needs_review' },
  ]);

  it('points at the build in flight instead of offering another', () => {
    view({ app: built.apps.b!, builds: appBuilds(built, 'b') });
    expect(screen.getByRole('status').textContent).toContain('A board: review it, then approve to publish');
    // In the status line and in the history.
    expect(screen.getAllByRole('link', { name: 'A board' }).map((link) => link.getAttribute('href'))).toEqual(['#/task/t1', '#/task/t1']);
    expect(screen.queryByLabelText(/Ask for a/)).toBeNull();
    expect(screen.getByText('The app runs here once its first build is approved.')).toBeTruthy();
  });

  it('asks for a change, starting from the active version, once no build is open', async () => {
    const act = actions();
    view({ actions: act, builds: [] });
    const box = screen.getByLabelText('Ask for a change');
    expect(box.getAttribute('placeholder')).toBe('Starts from v2');
    fireEvent.change(box, { target: { value: 'Group by area' } });
    fireEvent.click(screen.getByRole('button', { name: 'Build' }));
    await waitFor(() => expect(act.refineApp).toHaveBeenCalledWith('app1', { prompt: 'Group by area' }));
  });

  it('says when an approved build could not be published', () => {
    const failed = fold([{ seq: 4, ts, type: 'AppPublishFailed', appId: 'b', buildTaskId: 't1', reason: 'No index.html' }], built);
    view({ app: failed.apps.b!, builds: [] });
    expect(screen.getByRole('alert').textContent).toContain('An approved build could not be published: No index.html');
  });
});

const noStarters: StarterSource = { list: () => Promise.resolve([]), install: () => Promise.reject(new Error('none')) };

describe('AppsView', () => {
  it('starts a build from a prompt and goes to the new app', async () => {
    const buildApp = vi.fn(() => Promise.resolve({ appId: 'new', taskId: 't1' }));
    const onBuilt = vi.fn();
    render(<AppsView apps={{}} buildApp={buildApp} onBuilt={onBuilt} starters={noStarters} />);
    const build = screen.getByRole('button', { name: 'Build it' });
    expect(build).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('Ask for an app'), { target: { value: 'A board of my PRs' } });
    fireEvent.click(screen.getByLabelText('Auto mode'));
    fireEvent.click(build);
    await waitFor(() => expect(onBuilt).toHaveBeenCalledWith('new'));
    expect(buildApp).toHaveBeenCalledWith({ prompt: 'A board of my PRs', autonomy: 'auto' });
  });

  it('lists apps, with archived ones apart', () => {
    render(<AppsView apps={state.apps} starters={noStarters} />);
    expect(screen.getByRole('list', { name: 'Apps' }).textContent).toContain('Triage board');
    expect(screen.getByRole('list', { name: 'Apps' }).textContent).toContain('v2 of 2');
    expect(screen.getByRole('list', { name: 'Archived apps' }).textContent).toContain('Old tool');
  });

  it('explains how to add the first app', () => {
    render(<AppsView apps={{}} starters={noStarters} />);
    expect(screen.getByText(/add a starter below/)).toBeTruthy();
  });

  it('adds a starter as a new app and goes to it', async () => {
    const install = vi.fn(() => Promise.resolve({ appId: 'started', version: 1 }));
    const list = () => Promise.resolve([{ id: 'repo-dashboard', name: 'Repo dashboard', description: 'One repository at a glance' }]);
    const onBuilt = vi.fn();
    render(<AppsView apps={{}} starters={{ list, install }} onBuilt={onBuilt} />);
    expect(await screen.findByText('One repository at a glance')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add Repo dashboard' }));
    await waitFor(() => expect(onBuilt).toHaveBeenCalledWith('started'));
    expect(install).toHaveBeenCalledWith('repo-dashboard');
  });

  it('shows no starters section when the daemon offers none or cannot be reached', async () => {
    const list = vi.fn(() => Promise.reject(new Error('down')));
    render(<AppsView apps={{}} starters={{ list, install: () => Promise.reject(new Error('none')) }} />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Starters' })).toBeNull();
  });
});
