import { ReportSchema, type Report } from '@proofdeck/shared';

const FENCE = 'proofdeck-report';

/** Appended to every prompt. Runner-agnostic: any agent that can follow instructions can comply. */
export const REPORT_INSTRUCTIONS = `

---
When you have finished, end your final message with a report in exactly this form:

\`\`\`${FENCE}
{"summary": "...", "assumptions": ["..."], "uncertainties": ["..."]}
\`\`\`

- summary: what you changed and why, in one to three sentences.
- assumptions: things you took as given without verifying them.
- uncertainties: things you are unsure about, could not verify, or that the reviewer should check.
The block must be valid JSON. Use an empty array only when there is truly nothing to list. A person will read this before they read your diff.`;

export const REPORT_REMINDER = `Your last message did not end with the required report. Do not make further changes. Reply with only the report, in exactly this form:

\`\`\`${FENCE}
{"summary": "...", "assumptions": ["..."], "uncertainties": ["..."]}
\`\`\``;

export function formatReport(report: Report): string {
  return `\`\`\`${FENCE}\n${JSON.stringify(report)}\n\`\`\``;
}

/** The last valid report block in `text`, or null. */
export function parseReport(text: string): Report | null {
  const blocks = [...text.matchAll(new RegExp('```' + FENCE + '\\s*\\n([\\s\\S]*?)```', 'g'))];
  for (const block of blocks.reverse()) {
    try {
      const parsed = ReportSchema.safeParse(JSON.parse(block[1]!));
      if (parsed.success) return parsed.data;
    } catch {
      // not JSON; try an earlier block
    }
  }
  return null;
}
