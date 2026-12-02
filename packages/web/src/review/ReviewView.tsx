import { Suspense, lazy, useState, type ReactNode } from 'react';
import type {
  ChangeState,
  CheckComparison,
  CheckResult,
  CheckVerdict,
  DecisionRecord,
  Evidence,
  Report,
  Review,
  RiskLevel,
} from '@proofdeck/shared';
import { useExposure, type ExposureTracker } from '../exposure';
import { duration, plural } from '../format';

const DiffView = lazy(() => import('./DiffView'));

type ReviewFile = Review['files'][number];

interface Props {
  /** The Change under review, from folded state. Its origin does not matter here. */
  change: ChangeState;
  review: Review;
  /** Reports what the reader opens. Omitted in contexts where nobody is reviewing. */
  exposure?: ExposureTracker;
}

/*
 * The review surface. Order is the point: what the author claims and
 * decided, then what actually ran, then where the risk is. The raw diff
 * comes last, per file, and only when asked for.
 */
export function ReviewView({ change, review, exposure }: Props) {
  return (
    <>
      <ReportSection report={review.report} headSha={review.headSha} exposure={exposure} fromTask={change.origin.kind === 'task'} />
      <DecisionsSection decisions={change.decisions} gaps={review.decisionGaps} headSha={review.headSha} exposure={exposure} />
      <EvidenceSection evidence={review.evidence} />
      <FilesSection changeId={change.id} headSha={review.headSha} files={review.files} error={review.filesError} exposure={exposure} />
    </>
  );
}

// ── 1. What the author says ───────────────────────────────────────────────

function ReportSection(props: { report: Report | null; headSha: string; exposure?: ExposureTracker; fromTask: boolean }) {
  const { report, headSha, exposure, fromTask } = props;
  // The summary is on screen for as long as the review is.
  useExposure(exposure, 'summary', 'summary', headSha, report !== null);
  return (
    <section aria-labelledby="report-heading">
      <h2 id="report-heading">{fromTask ? 'What the agent says it did' : 'What the author says'}</h2>
      {report ? (
        <>
          <p className="summary">{report.summary}</p>
          <div className="columns">
            <Claims title="Assumptions" hint="Taken as given, not verified" items={report.assumptions} />
            <Claims title="Uncertainties" hint="Unsure, or could not check" items={report.uncertainties} />
          </div>
        </>
      ) : (
        <p className="note warn" role="alert">
          {fromTask
            ? 'The agent did not provide the required summary, assumptions and uncertainties, even when asked a second time. Nothing below is explained by its author.'
            : 'This pull request was written outside Proofdeck, so it carries no structured summary, assumptions or uncertainties. Read its description on the forge.'}
        </p>
      )}
    </section>
  );
}

function Claims({ title, hint, items }: { title: string; hint: string; items: string[] }) {
  return (
    <div className="claims">
      <h3>
        {title} <span className="count">{items.length}</span>
      </h3>
      <p className="hint">{hint}</p>
      {items.length === 0 ? (
        <p className="muted">None listed.</p>
      ) : (
        <ul>
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── 2. Decisions ──────────────────────────────────────────────────────────

function DecisionsSection(props: { decisions: DecisionRecord[]; gaps: Review['decisionGaps']; headSha: string; exposure?: ExposureTracker }) {
  const { decisions, gaps } = props;
  return (
    <section aria-labelledby="decisions-heading">
      <h2 id="decisions-heading">
        Decisions <span className="count">{decisions.length}</span>
      </h2>
      <p className="hint">Choices the agent made that the diff alone would not explain. Open one to read why.</p>
      {gaps.length > 0 && (
        <p className="note warn">
          No decision was recorded for {gaps.map((gap) => `${gap.path} (${gap.kind})`).join(', ')}. Changes of this kind
          are supposed to come with one.
        </p>
      )}
      {decisions.length === 0 ? (
        <p className="muted">None recorded.</p>
      ) : (
        <ul className="decisions">
          {decisions.map((decision) => (
            <DecisionRow key={decision.id} decision={decision} headSha={props.headSha} exposure={props.exposure} />
          ))}
        </ul>
      )}
    </section>
  );
}

function DecisionRow({ decision, headSha, exposure }: { decision: DecisionRecord; headSha: string; exposure?: ExposureTracker }) {
  const [open, setOpen] = useState(false);
  useExposure(exposure, 'decision', decision.id, headSha, open);
  return (
    <li className="decision">
      <button type="button" className="decision-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{decision.summary}</span>
        <span className="areas">
          {decision.areas.map((area) => (
            <span key={area} className="tag area">
              {area}
            </span>
          ))}
        </span>
        <span className="chevron" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
      </button>
      {open && (
        <div className="decision-body">
          <h4>Why</h4>
          <p>{decision.rationale}</p>
          <h4>Considered and rejected</h4>
          {decision.alternativesRejected.length === 0 ? (
            <p className="muted">Nothing listed.</p>
          ) : (
            <ul>
              {decision.alternativesRejected.map((alternative, index) => (
                <li key={index}>{alternative}</li>
              ))}
            </ul>
          )}
          {decision.files.length > 0 && (
            <p className="hint">
              Concerns{' '}
              {decision.files.map((file, index) => (
                <span key={file}>
                  {index > 0 && ', '}
                  <code>{file}</code>
                </span>
              ))}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

// ── 3. Evidence ───────────────────────────────────────────────────────────

const VERDICT: Record<CheckVerdict, { label: string; tone: 'good' | 'bad' | 'neutral' }> = {
  fixed: { label: 'Fixed', tone: 'good' },
  regressed: { label: 'Regressed', tone: 'bad' },
  still_passing: { label: 'Still passing', tone: 'good' },
  still_failing: { label: 'Still failing', tone: 'bad' },
  passing: { label: 'Passing', tone: 'good' },
  failing: { label: 'Failing', tone: 'bad' },
  pending: { label: 'Not re-run yet', tone: 'neutral' },
};

function EvidenceSection({ evidence }: { evidence: Evidence }) {
  const failed = evidence.commands.filter((command) => command.exitCode !== 0).length;
  return (
    <section aria-labelledby="evidence-heading">
      <h2 id="evidence-heading">Evidence</h2>
      {evidence.notes.map((note, index) => (
        <p key={index} className={`note ${note.level}`}>
          {note.text}
        </p>
      ))}

      {evidence.checks.length > 0 && (
        <>
          <h3>Checks, before and after</h3>
          <p className="hint">Run by proofdeck in the task's worktree, not by the agent.</p>
          <table className="checks">
            <thead>
              <tr>
                <th scope="col">Check</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {evidence.checks.map((check) => (
                <CheckRow key={check.command} check={check} />
              ))}
            </tbody>
          </table>
        </>
      )}

      {evidence.setup.some((step) => step.exitCode !== 0) && (
        <>
          <h3>Setup</h3>
          <ul className="runs">
            {evidence.setup.map((step, index) => (
              <Run key={index} {...step} />
            ))}
          </ul>
        </>
      )}

      {evidence.commands.length > 0 && (
        <>
          <h3>
            Commands the agent ran <span className="count">{evidence.commands.length}</span>
            {failed > 0 && <span className="count bad">{failed} failed</span>}
          </h3>
          <ul className="runs">
            {evidence.commands.map((command) => (
              <Run key={command.seq} {...command} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function CheckRow({ check }: { check: CheckComparison }) {
  const [open, setOpen] = useState(false);
  const verdict = VERDICT[check.verdict];
  const output = check.after?.outputTail || check.before?.outputTail;
  return (
    <>
      <tr>
        <th scope="row">
          <code>{check.command}</code>
        </th>
        <td>
          <CheckCell result={check.before} />
        </td>
        <td>
          <CheckCell result={check.after} />
        </td>
        <td>
          <span className={`badge ${verdict.tone}`}>{verdict.label}</span>
          {output && (
            <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'Hide output' : 'Output'}
            </button>
          )}
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={4}>
            {check.before?.outputTail && <Output label="Before" text={check.before.outputTail} />}
            {check.after?.outputTail && <Output label="After" text={check.after.outputTail} />}
          </td>
        </tr>
      )}
    </>
  );
}

function CheckCell({ result }: { result: CheckResult | null }) {
  if (!result) return <span className="muted">—</span>;
  const passed = result.exitCode === 0;
  return (
    <span className={passed ? 'good' : 'bad'}>
      {passed ? '✓ Pass' : `✗ Fail (exit ${result.exitCode})`}
      {result.counts && (
        <span className="detail">
          {result.counts.passed} passed, {result.counts.failed} failed
        </span>
      )}
    </span>
  );
}

function Run(props: { command: string; exitCode: number; durationMs: number; outputTail: string }) {
  const [open, setOpen] = useState(false);
  const passed = props.exitCode === 0;
  return (
    <li>
      <div className="run">
        <span className={passed ? 'good' : 'bad'} title={`exit ${props.exitCode}`}>
          {passed ? '✓' : `✗ exit ${props.exitCode}`}
        </span>
        <code>{props.command}</code>
        <span className="muted">{duration(props.durationMs)}</span>
        {props.outputTail && (
          <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide output' : 'Output'}
          </button>
        )}
      </div>
      {open && <Output text={props.outputTail} />}
    </li>
  );
}

function Output({ label, text }: { label?: string; text: string }) {
  return (
    <figure className="output">
      {label && <figcaption>{label}</figcaption>}
      <pre>{text}</pre>
    </figure>
  );
}

// ── 4. Changed files by risk ──────────────────────────────────────────────

const LEVELS: { level: RiskLevel; title: string }[] = [
  { level: 'high', title: 'High risk' },
  { level: 'medium', title: 'Medium risk' },
  { level: 'low', title: 'Low risk' },
];

function FilesSection(props: { changeId: string; headSha: string; files: ReviewFile[]; error: string | null; exposure?: ExposureTracker }) {
  const { files } = props;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);

  let body: ReactNode;
  if (props.error) body = <p className="note warn">Could not read the changed files: {props.error}</p>;
  else if (files.length === 0) body = <p className="muted">This change touches no files.</p>;
  else
    body = LEVELS.map(({ level, title }) => {
      const group = files.filter((file) => file.level === level);
      if (group.length === 0) return null;
      return (
        <div key={level} className="risk-group">
          <h3 className={`risk-title ${level}`}>
            {title} <span className="count">{group.length}</span>
          </h3>
          <ul className="files">
            {group.map((file) => (
              <FileRow key={file.path} changeId={props.changeId} headSha={props.headSha} file={file} exposure={props.exposure} />
            ))}
          </ul>
        </div>
      );
    });

  return (
    <section aria-labelledby="files-heading">
      <h2 id="files-heading">
        Changed files, riskiest first
        {files.length > 0 && (
          <span className="totals">
            {plural(files.length, 'file')} <span className="good">+{additions}</span> <span className="bad">−{deletions}</span>
          </span>
        )}
      </h2>
      {files.length > 0 && (
        <p className="hint">
          Score = path pattern + test coverage + size, capped at 100. High is 50 or more, medium is 25 or more. Each
          file lists what it scored for.
        </p>
      )}
      {body}
    </section>
  );
}

function FileRow({ changeId, headSha, file, exposure }: { changeId: string; headSha: string; file: ReviewFile; exposure?: ExposureTracker }) {
  const [open, setOpen] = useState(false);
  useExposure(exposure, 'file_diff', file.path, headSha, open);
  return (
    <li className="file">
      <button type="button" className="file-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`score ${file.level}`} aria-label={`Risk score ${file.score}`}>
          {file.score}
        </span>
        <span className="file-path">
          <code>{file.path}</code>
          <span className="tag area">{file.area}</span>
          {file.status !== 'modified' && <span className="tag">{file.status}</span>}
        </span>
        <span className="file-size">
          {file.binary ? (
            'binary'
          ) : (
            <>
              <span className="good">+{file.additions}</span> <span className="bad">−{file.deletions}</span>
            </>
          )}
        </span>
        <span className="chevron" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
      </button>
      <ul className="reasons" aria-label={`Why ${file.path} scored ${file.score}`}>
        {file.reasons.map((reason, index) => (
          <li key={index} className={reason.points > 0 ? 'scored' : ''}>
            <span className="points">{reason.points > 0 ? `+${reason.points}` : '0'}</span> {reason.label}
          </li>
        ))}
      </ul>
      {open && (
        <div className="diff">
          <Suspense fallback={<p className="muted">Loading diff…</p>}>
            <DiffView changeId={changeId} path={file.path} />
          </Suspense>
        </div>
      )}
    </li>
  );
}
