import proofdeck from '/apps/sdk.js';

/*
 * Reads package.json from the picked repository, asks the npm registry for
 * each dependency's latest version (through proofdeck.fetch), and lists what
 * is behind. Ticking rows and clicking "Ask an agent to upgrade" starts one
 * proofdeck task for them. The last check per repository is kept in storage.
 */

const results = document.getElementById('results');
const scope = document.getElementById('scope');
const checked = document.getElementById('checked');
const notice = document.getElementById('notice');
const checkButton = document.getElementById('check');
const upgradeButton = document.getElementById('upgrade');
const outdatedOnly = document.getElementById('outdated-only');

const REGISTRY = 'https://registry.npmjs.org/';
const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

let context = null;
let report = null; // { repo, at, rows: [{ name, section, wanted, current, latest, level, error }] }
const selected = new Set();
let checking = false;

/** Storage keys are at most 200 characters; the end of a path is the part that tells repositories apart. */
const reportKey = (repo) => `report:${repo.slice(-190)}`;

const escape = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The version a range starts from (^1.2.3 -> 1.2.3), or null for ranges that are not plain registry versions. */
function baseVersion(range) {
  if (/^(workspace:|file:|link:|git|github:|https?:|npm:|catalog:)/.test(range) || range.includes('/')) return null;
  const match = /(\d+)\.(\d+|x|\*)?(?:\.(\d+|x|\*))?/.exec(range);
  if (!match) return null;
  const part = (s) => (s === undefined || s === 'x' || s === '*' ? 0 : Number(s));
  return [Number(match[1]), part(match[2]), part(match[3])];
}

function parse(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? match.slice(1, 4).map(Number) : null;
}

function level(current, latest) {
  if (!current || !latest) return null;
  if (latest[0] !== current[0]) return latest[0] > current[0] ? 'major' : null;
  if (latest[1] !== current[1]) return latest[1] > current[1] ? 'minor' : null;
  return latest[2] > current[2] ? 'patch' : null;
}

async function latestVersion(name) {
  const path = name.startsWith('@') ? name.replace('/', '%2F') : encodeURIComponent(name);
  const res = await proofdeck.fetch(`${REGISTRY}${path}/latest`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(res.status === 404 ? 'not on npm' : `registry answered ${res.status}`);
  return (await res.json()).version;
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function pool(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

async function check() {
  const repo = context?.repo;
  if (!repo || checking) return;
  checking = true;
  selected.clear();
  notice.innerHTML = '';
  render();
  try {
    const file = await proofdeck.readFile('package.json', { repo });
    if (file.content === null) throw new Error('package.json is too large or not text');
    const pkg = JSON.parse(file.content);
    const deps = SECTIONS.flatMap((section) => Object.entries(pkg[section] ?? {}).map(([name, wanted]) => ({ name, section, wanted: String(wanted) })));
    const rows = await pool(deps, 6, async (dep) => {
      const current = baseVersion(dep.wanted);
      if (!current) return { ...dep, current: null, latest: null, level: null, error: 'not a registry version' };
      try {
        const latest = await latestVersion(dep.name);
        return { ...dep, current: current.join('.'), latest, level: level(current, parse(latest)), error: null };
      } catch (error) {
        return { ...dep, current: current.join('.'), latest: null, level: null, error: error.message };
      }
    });
    report = { repo, at: new Date().toISOString(), rows };
    await proofdeck.storage.set(reportKey(repo), report);
  } catch (error) {
    notice.innerHTML = `<p class="note">Could not check ${escape(repo)}: ${escape(error.message)}</p>`;
  } finally {
    checking = false;
    render();
  }
}

async function upgrade() {
  const repo = context?.repo;
  const rows = (report?.rows ?? []).filter((row) => selected.has(row.name));
  if (!repo || rows.length === 0) return;
  upgradeButton.disabled = true;
  const list = rows.map((row) => `- ${row.name} (${row.section}): ${row.wanted} -> ${row.latest}${row.level === 'major' ? ' (major)' : ''}`).join('\n');
  const prompt = `Upgrade these npm dependencies in package.json to their latest versions:\n\n${list}\n\nUpdate the lockfile with the package manager this repository uses. For major upgrades, read the package's changelog or release notes, fix any breaking changes in our code, and say in your report what changed. Run the tests.`;
  try {
    const { taskId } = await proofdeck.createTask(prompt, { repo });
    selected.clear();
    notice.innerHTML = `<p class="note">Started a task for ${rows.length} upgrade${rows.length === 1 ? '' : 's'}. <button class="link" data-task="${escape(taskId)}">Open it in proofdeck</button></p>`;
  } catch (error) {
    notice.innerHTML = `<p class="note">Could not start the task: ${escape(error.message)}</p>`;
  }
  render();
}

function render() {
  const repo = context?.repo ?? null;
  scope.textContent = repo ?? '';
  checkButton.disabled = !repo || checking;
  checkButton.textContent = checking ? 'Checking…' : 'Check now';
  upgradeButton.disabled = selected.size === 0;
  upgradeButton.textContent = selected.size ? `Ask an agent to upgrade ${selected.size}` : 'Ask an agent to upgrade';
  if (!repo) {
    results.innerHTML = '<p class="muted">Pick a repository in the toolbar above. Repositories appear once proofdeck has run a task in them.</p>';
    checked.textContent = '';
    return;
  }
  if (!report || report.repo !== repo) {
    results.innerHTML = checking ? '<p class="muted">Asking the npm registry…</p>' : '<p class="muted">Not checked yet. Click "Check now".</p>';
    checked.textContent = '';
    return;
  }
  checked.textContent = `checked ${new Date(report.at).toLocaleString()}`;
  const outdated = report.rows.filter((row) => row.level);
  const shown = outdatedOnly.checked ? outdated : report.rows;
  const order = { major: 0, minor: 1, patch: 2 };
  shown.sort((a, b) => (order[a.level] ?? 3) - (order[b.level] ?? 3) || a.name.localeCompare(b.name));
  if (shown.length === 0) {
    results.innerHTML = `<p class="muted">All ${report.rows.length} dependencies are on their latest version.</p>`;
    return;
  }
  results.innerHTML = `<table>
    <thead><tr><th></th><th>Package</th><th>Section</th><th>Wanted</th><th>Latest</th><th></th></tr></thead>
    <tbody>${shown
      .map(
        (row) => `<tr>
          <td>${row.level ? `<input type="checkbox" data-name="${escape(row.name)}" ${selected.has(row.name) ? 'checked' : ''} aria-label="Upgrade ${escape(row.name)}" />` : ''}</td>
          <td class="name">${escape(row.name)}</td>
          <td class="muted">${escape(row.section)}</td>
          <td>${escape(row.wanted)}</td>
          <td>${escape(row.latest ?? '–')}</td>
          <td>${row.level ? `<span class="${row.level}">${row.level}</span>` : `<span class="muted">${escape(row.error ?? '')}</span>`}</td>
        </tr>`,
      )
      .join('')}</tbody></table>
    <p class="muted">${outdated.length} of ${report.rows.length} behind.</p>`;
}

checkButton.addEventListener('click', () => void check());
upgradeButton.addEventListener('click', () => void upgrade());
outdatedOnly.addEventListener('change', render);
results.addEventListener('change', (event) => {
  const name = event.target.dataset?.name;
  if (!name) return;
  if (event.target.checked) selected.add(name);
  else selected.delete(name);
  render();
});
notice.addEventListener('click', (event) => {
  const link = event.target.closest('[data-task]');
  if (link) void proofdeck.open({ taskId: link.dataset.task });
});

async function load(next) {
  context = next;
  selected.clear();
  notice.innerHTML = '';
  report = context.repo ? ((await proofdeck.storage.get(reportKey(context.repo))) ?? null) : null;
  render();
}

proofdeck.onContext((next) => {
  if (next.repo !== context?.repo) void load(next);
  else context = next;
});
try {
  await load(await proofdeck.getContext());
} catch (error) {
  results.textContent = `Could not reach proofdeck: ${error.message}`;
}
