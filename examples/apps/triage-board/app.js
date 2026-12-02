import proofdeck from '/apps/sdk.js';

/*
 * A triage board over proofdeck's own state: what needs you, what is
 * running, the pull requests waiting on review, and what merged lately.
 * It re-reads state whenever an event arrives, so it stays live.
 */

const board = document.getElementById('board');
const scope = document.getElementById('scope');
const live = document.getElementById('live');
const allRepos = document.getElementById('all-repos');

let context = null;
let refreshing = null;

const WEEK = 7 * 24 * 60 * 60 * 1000;

function maxRisk(state, task) {
  let risk = null;
  for (const id of task.changeIds) {
    for (const file of state.changes[id]?.files ?? []) {
      if (typeof file.risk === 'number') risk = Math.max(risk ?? 0, file.risk);
    }
  }
  return risk;
}

function riskLabel(risk) {
  if (risk === null) return '';
  const level = risk >= 70 ? 'high' : risk >= 40 ? 'medium' : 'low';
  return `<span class="risk-${level}">risk ${risk}</span>`;
}

const escape = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function taskCard(state, task) {
  const files = task.changeIds.reduce((n, id) => n + (state.changes[id]?.files.length ?? 0), 0);
  const meta = [task.status.replace(/_/g, ' '), files ? `${files} files` : '', riskLabel(maxRisk(state, task))].filter(Boolean);
  return `<button class="card" data-task="${escape(task.id)}"><span class="title">${escape(task.title)}</span><span class="meta">${meta.join(' · ')}</span></button>`;
}

function prCard(pr) {
  const meta = [`${pr.repo}#${pr.number}`, `by ${pr.author}`, pr.draft ? 'draft' : '', pr.reviewRequested.length ? `review: ${pr.reviewRequested.join(', ')}` : ''];
  return `<button class="card" data-change="${escape(pr.changeId)}"><span class="title">${escape(pr.title)}</span><span class="meta">${meta.filter(Boolean).map(escape).join(' · ')}</span></button>`;
}

function lane(title, cards) {
  return `<section class="lane"><h2><span>${title}</span><span class="muted">${cards.length}</span></h2>${cards.join('') || '<p class="empty">Nothing here.</p>'}</section>`;
}

function render(state) {
  const repo = allRepos.checked ? null : context?.repo ?? null;
  scope.textContent = repo ? repo : 'every repository';
  const tasks = Object.values(state.tasks)
    .filter((task) => !repo || task.repoPath === repo)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const needsYou = tasks.filter((t) => !t.merging && (t.status === 'awaiting_approval' || t.status === 'needs_review' || t.status === 'failed'));
  const running = tasks.filter((t) => t.status === 'running' || t.status === 'queued' || t.merging);
  const merged = tasks.filter((t) => t.status === 'done' && Date.now() - Date.parse(t.updatedAt) < WEEK).slice(0, 8);
  const prs = Object.values(state.pullRequests)
    .filter((pr) => pr.status === 'open')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  board.innerHTML = [
    lane('Needs you', needsYou.map((t) => taskCard(state, t))),
    lane('Running', running.map((t) => taskCard(state, t))),
    lane('Open pull requests', prs.map(prCard)),
    lane('Merged this week', merged.map((t) => taskCard(state, t))),
  ].join('');
}

/** Coalesces bursts of events (an agent streams many) into one re-read. */
function refresh() {
  refreshing ??= new Promise((resolve) => setTimeout(resolve, 150))
    .then(() => proofdeck.getState())
    .then(render)
    .catch((error) => {
      board.textContent = `Could not read proofdeck's state: ${error.message}`;
    })
    .finally(() => {
      refreshing = null;
    });
}

board.addEventListener('click', (event) => {
  const card = event.target.closest('.card');
  if (!card) return;
  void proofdeck.open(card.dataset.task ? { taskId: card.dataset.task } : { changeId: card.dataset.change });
});
allRepos.addEventListener('change', refresh);

proofdeck.onContext((next) => {
  context = next;
  refresh();
});
proofdeck.onEvent(refresh);
context = await proofdeck.getContext();
live.textContent = 'live';
live.classList.add('on');
render(await proofdeck.getState());
