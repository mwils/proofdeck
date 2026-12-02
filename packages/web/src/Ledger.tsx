import { debtByArea, type State } from '@proofdeck/shared';

/**
 * What has been merged, per area, and how much of it nobody opened in
 * Proofdeck. Two different facts are kept in separate columns: lines nobody
 * viewed, and lines on changes approved on a forge, where they may have been
 * read without Proofdeck seeing it.
 */
export function Ledger({ state }: { state: State }) {
  const rows = Object.entries(debtByArea(state)).sort(
    ([a, x], [b, y]) =>
      y.unviewedLines + y.viewedElsewhereOrNotAtAllLines - (x.unviewedLines + x.viewedElsewhereOrNotAtAllLines) || a.localeCompare(b),
  );
  return (
    <section className="ledger" aria-labelledby="ledger-heading">
      <h2 id="ledger-heading">Merged, by area</h2>
      <p className="hint">
        Lines merged whose final version nobody opened in Proofdeck. Opening a file later counts: this can be paid down.
      </p>
      {rows.length === 0 ? (
        <p className="muted">Nothing has been merged yet.</p>
      ) : (
        <table className="checks">
          <thead>
            <tr>
              <th scope="col">Area</th>
              <th scope="col">Lines merged</th>
              <th scope="col">Unviewed</th>
              <th scope="col">Viewed elsewhere or not at all</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([area, debt]) => (
              <tr key={area}>
                <th scope="row">{area}</th>
                <td>{debt.mergedLines}</td>
                <td>{debt.unviewedLines}</td>
                <td>{debt.viewedElsewhereOrNotAtAllLines}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
