import type { JSX } from 'react';
import { waitingOnMe, type Me, type State, type WaitingItem, type WaitingKind } from '@proofdeck/shared';
import './waiting.css';

const GROUPS: { kind: WaitingKind; label: string }[] = [
  { kind: 'review_requested', label: 'Awaiting my review' },
  { kind: 'my_pull_request', label: 'My open pull requests' },
  { kind: 'my_task', label: 'My open tasks' },
];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Item({ item, state }: { item: WaitingItem; state: State }): JSX.Element {
  const change = state.changes[item.changeId];
  const pr = state.pullRequests[item.changeId];
  // A task's review surface is its task page; a pull request has only its Change.
  const href =
    item.kind === 'my_task' && change ? `#/task/${encodeURIComponent(change.origin.ref)}` : `#/change/${encodeURIComponent(item.changeId)}`;
  return (
    <li className="waiting-item">
      <a href={href}>{item.title}</a>
      {pr && <span className="muted"> {pr.repo}#{pr.number}</span>}
      <span className="muted waiting-item-facts">
        {plural(item.unviewedLines, 'unviewed line', 'unviewed lines')}
        {item.changedSinceViewed.length > 0 &&
          `, ${plural(item.changedSinceViewed.length, 'file', 'files')} changed since you viewed them`}
      </span>
    </li>
  );
}

export function WaitingView(props: { state: State; me: Me }): JSX.Element {
  const { state, me } = props;
  const areas = waitingOnMe(state, me);
  return (
    <div className="waiting">
      <h1>Waiting on me</h1>
      {areas.length === 0 && <p className="muted">Nothing is waiting on you.</p>}
      {me.githubLogin === null && (
        <p className="hint">Pull requests are not shown because no GitHub login is configured for this user.</p>
      )}
      {areas.map((area) => (
        <section key={area.area} className="waiting-area" aria-label={area.area}>
          <h2>{area.area}</h2>
          <dl className="waiting-facts">
            <div>
              <dt>Unviewed lines</dt>
              <dd>{area.unviewedLines}</dd>
            </div>
            <div>
              <dt>Files changed since I viewed them</dt>
              <dd>{area.changedSinceViewed}</dd>
            </div>
            <div>
              <dt>risk × unviewed</dt>
              <dd>
                risk {area.risk} × {area.unviewedLines} unviewed lines
              </dd>
            </div>
          </dl>
          {GROUPS.map(({ kind, label }) => {
            const items = area.items.filter((i) => i.kind === kind);
            if (items.length === 0) return null;
            return (
              <div key={kind} className="waiting-group">
                <h3 className="muted">{label}</h3>
                <ul>
                  {items.map((item) => (
                    <Item key={item.changeId} item={item} state={state} />
                  ))}
                </ul>
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
