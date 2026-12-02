import { AgentReportSchema, type AgentReport, type DecisionGap } from '@proofdeck/shared';

const FENCE = 'proofdeck-report';

const FORM = `\`\`\`${FENCE}
{
  "summary": "...",
  "assumptions": ["..."],
  "uncertainties": ["..."],
  "decisions": [
    {"summary": "...", "rationale": "...", "alternativesRejected": ["..."], "files": ["path/from/repo/root"]}
  ]
}
\`\`\``;

/** Appended to every prompt. Runner-agnostic: any agent that can follow instructions can comply. */
export const REPORT_INSTRUCTIONS = `

---
When you have finished, end your final message with a report in exactly this form:

${FORM}

- summary: what you changed and why, in one to three sentences.
- assumptions: things you took as given without verifying them.
- uncertainties: things you are unsure about, could not verify, or that the reviewer should check.
- decisions: every non-obvious choice you made. For each: what you chose (summary), why (rationale), what you considered and did not do (alternativesRejected), and the files it concerns. You MUST record a decision for any change to a public interface, a database schema or migration, a dependency, or configuration. Record others whenever a reader could not tell from the diff why it is the way it is.
The block must be valid JSON. Use an empty array only when there is truly nothing to list. A person will read this before they read your diff, and it is how they keep up with what changed.`;

export const REPORT_REMINDER = `Your last message did not end with the required report. Do not make further changes. Reply with only the report, in exactly this form:

${FORM}`;

/** Asks for the decisions behind changes that require one and have none. */
export function decisionsReminder(gaps: readonly DecisionGap[]): string {
  const list = gaps.map((gap) => `- ${gap.path} (${gap.kind} change)`).join('\n');
  return `Your report records no decision covering these changes, and each of them requires one:

${list}

Do not make further changes. Reply with only the full report again, in the same form, with a decision for each of these added to "decisions" and the file path listed in that decision's "files".

${FORM}`;
}

export function formatReport(report: Partial<AgentReport> & Pick<AgentReport, 'summary'>): string {
  return `\`\`\`${FENCE}\n${JSON.stringify(report)}\n\`\`\``;
}

/** The last valid report block in `text`, or null. */
export function parseReport(text: string): AgentReport | null {
  const blocks = [...text.matchAll(new RegExp('```' + FENCE + '\\s*\\n([\\s\\S]*?)```', 'g'))];
  for (const block of blocks.reverse()) {
    try {
      const parsed = AgentReportSchema.safeParse(JSON.parse(block[1]!));
      if (parsed.success) return parsed.data;
    } catch {
      // not JSON; try an earlier block
    }
  }
  return null;
}
