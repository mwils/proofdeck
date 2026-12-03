import proofdeck from '/apps/sdk.js';

/*
 * One repository at a glance, from proofdeck's own state: how agents have
 * been doing there, where the code is changing, what looks risky, and what
 * merged without anyone opening its diff. A button asks Claude for a
 * summary of the week; the last one is kept in the app's storage.
 */

const dashboard = document.getElementById('dashboard');
const scope = document.getElementById('scope');
const live = document.getElementById('live');

const WEEK = 7 * 24 * 60 * 60 * 1000;
let context = null;
let latest = null;
let summary = null; // { repo, text, at }
let summarising = false;
let refreshing = null;

const escape = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function panel(title, body) {
  return `<section class="lane"><h2><span>${escape(title)}</span></h2>${body}</section>`;
}

function rows(items, empty = 'Nothing yet.') {
  return items.length ? `<ul class="rows">${items.join('')}</ul>` : `<p class="empty">${empty}</p>`;
}

/** Tasks and changes for one repository, with each change's files. */
function scoped(state, repo) {
  const tasks = Object.values(state.tasks).filter((t) => t.repoPath === repo);
  const changes = Object.values(state.changes).filter((c) => c.repo === repo);
  return { tasks, changes };
}

/** Files of merged changes whose diff nobody had open at the head they merged at. */
function unseen(changes) {
  const out = [];
  for (const change of changes) {
    if (change.status !== 'merged') continue;
    const seen = new Set(change.exposures.filter((e) => e.kind === 'file_diff' && e.headSha === change.headSha).map((e) => e.target));
    for (const file of change.files) if (!seen.has(file.path)) out.push({ change, file });
  }
  return out.sort((a, b) => (b.file.risk ?? 0) - (a.file.risk ?? 0) || b.change.updatedAt.localeCompare(a.change.updatedAt));
}

function render(state) {
  latest = state;
  const repo = context?.repo ?? null;
  scope.textContent = repo ?? '';
  if (!repo) {
    dashboard.innerHTML = '<p class="muted">Pick a repository in the toolbar above. Repositories appear once proofdeck has run a task in them.</p>';
    return;
  }
  const { tasks, changes } = scoped(state, repo);
  const now = Date.now();
  const recent = (iso) => now - Date.parse(iso) < WEEK;
  const done = tasks.filter((t) => t.status === 'done');
  const finished = tasks.filter((t) => t.status === 'done' || t.status === 'failed' || t.status === 'discarded');
  const open = tasks.filter((t) => !['done', 'failed', 'discarded'].includes(t.status));

  const stats = [
    [tasks.filter((t) => recent(t.createdAt)).length, 'tasks this week'],
    [open.length, 'open'],
    [done.filter((t) => recent(t.updatedAt)).length, 'merged this week'],
    [finished.length ? `${Math.round((100 * done.length) / finished.length)}%` : '–', 'of finished tasks merged'],
    [tasks.reduce((n, t) => n + t.commandsFailed, 0), 'failed commands'],
  ];

  const areas = new Map();
  const files = new Map();
  for (const change of changes) {
    for (const file of change.files) {
      const lines = file.additions + file.deletions;
      areas.set(file.area, (areas.get(file.area) ?? 0) + lines);
      const entry = files.get(file.path) ?? { path: file.path, changes: 0, risk: null };
      entry.changes += 1;
      if (typeof file.risk === 'number') entry.risk = Math.max(entry.risk ?? 0, file.risk);
      files.set(file.path, entry);
    }
  }
  const areaRows = [...areas].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const most = areaRows[0]?.[1] ?? 1;
  const busy = [...files.values()].sort((a, b) => b.changes - a.changes).slice(0, 8);
  const risky = [...files.values()].filter((f) => f.risk !== null).sort((a, b) => b.risk - a.risk).slice(0, 8);
  const notSeen = unseen(changes).slice(0, 10);
  const latestTasks = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8);
  const kept = summary && summary.repo === repo ? summary : null;

  dashboard.innerHTML = [
    `<div class="stats">${stats.map(([n, label]) => `<div class="stat"><strong>${escape(n)}</strong><span>${escape(label)}</span></div>`).join('')}</div>`,
    `<section class="lane summary"><h2><span>The week in a paragraph</span>
      <button class="action" id="summarise" ${summarising ? 'disabled' : ''}>${summarising ? 'Asking Claude…' : kept ? 'Ask again' : 'Ask Claude'}</button></h2>
      ${kept ? `<p>${escape(kept.text)}</p><span class="muted">${escape(new Date(kept.at).toLocaleString())}</span>` : '<p class="muted">A short summary of this week\'s tasks and changes, written by Claude from what proofdeck recorded.</p>'}
    </section>`,
    panel('Areas by lines changed', rows(areaRows.map(([area, lines]) => `<li><span style="flex:1">${escape(area)}<div class="bar" style="width:${Math.max(4, (100 * lines) / most)}%"></div></span><span class="muted">${lines}</span></li>`))),
    panel('Merged without a look', rows(notSeen.map(({ change, file }) => `<li><button class="link path" data-change="${escape(change.id)}" title="${escape(file.path)}">${escape(file.path)}</button><span class="muted">${typeof file.risk === 'number' ? `risk ${file.risk}` : ''}</span></li>`), 'Every merged file was looked at.')),
    panel('Riskiest files', rows(risky.map((f) => `<li><span class="path" title="${escape(f.path)}">${escape(f.path)}</span><span class="muted">risk ${f.risk}</span></li>`))),
    panel('Changed most often', rows(busy.map((f) => `<li><span class="path" title="${escape(f.path)}">${escape(f.path)}</span><span class="muted">${f.changes}×</span></li>`))),
    panel('Latest tasks', rows(latestTasks.map((t) => `<li><button class="link" data-task="${escape(t.id)}" title="${escape(t.title)}">${escape(t.title)}</button><span class="muted">${escape(t.status.replace(/_/g, ' '))}</span></li>`))),
  ].join('');
}

/** What Claude is given: only this week's facts for the picked repository. */
function weekFacts(state, repo) {
  const { tasks, changes } = scoped(state, repo);
  const recent = (iso) => Date.now() - Date.parse(iso) < WEEK;
  const lines = [`Repository: ${repo}`, '', 'Tasks this week:'];
  for (const t of tasks.filter((t) => recent(t.updatedAt))) {
    lines.push(`- [${t.status}] ${t.title}${t.report ? ` — ${t.report.summary}` : ''}`);
  }
  lines.push('', 'Changes this week (area: files):');
  for (const c of changes.filter((c) => recent(c.updatedAt))) {
    const byArea = {};
    for (const f of c.files) (byArea[f.area] ??= []).push(f.path);
    lines.push(`- ${c.status}: ${Object.entries(byArea).map(([a, p]) => `${a}: ${p.join(', ')}`).join('; ')}`);
    for (const d of c.decisions) lines.push(`  decision: ${d.summary}`);
  }
  return lines.join('\n').slice(0, 30_000);
}

async function summarise() {
  const repo = context?.repo;
  if (!repo || !latest || summarising) return;
  summarising = true;
  render(latest);
  try {
    const text = await proofdeck.claude.complete(weekFacts(latest, repo), {
      system: 'You summarise a week of work in a code repository for the engineer who owns it. Write one short paragraph, then at most three bullet points on what deserves a closer look. Plain text, no headings. Only use the facts given.',
    });
    summary = { repo, text: text.trim(), at: new Date().toISOString() };
    await proofdeck.storage.set('summary', summary);
  } catch (error) {
    summary = { repo, text: `Could not get a summary: ${error.message}`, at: new Date().toISOString() };
  } finally {
    summarising = false;
    render(latest);
  }
}

function refresh() {
  refreshing ??= new Promise((resolve) => setTimeout(resolve, 150))
    .then(() => proofdeck.getState())
    .then(render)
    .catch((error) => {
      dashboard.textContent = `Could not read proofdeck's state: ${error.message}`;
    })
    .finally(() => {
      refreshing = null;
    });
}

dashboard.addEventListener('click', (event) => {
  if (event.target.closest('#summarise')) return void summarise();
  const link = event.target.closest('[data-task],[data-change]');
  if (!link) return;
  void proofdeck.open(link.dataset.task ? { taskId: link.dataset.task } : { changeId: link.dataset.change });
});

proofdeck.onContext((next) => {
  context = next;
  refresh();
});
proofdeck.onEvent(refresh);
try {
  [context, summary] = await Promise.all([proofdeck.getContext(), proofdeck.storage.get('summary')]);
  live.textContent = 'live';
  live.classList.add('on');
  render(await proofdeck.getState());
} catch (error) {
  dashboard.textContent = `Could not reach proofdeck: ${error.message}`;
}
