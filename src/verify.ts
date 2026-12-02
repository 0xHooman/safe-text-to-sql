import { Complete, Verdict } from './types';

/**
 * The gate proves a query is SAFE. It does not prove the query ANSWERS the
 * question: a wrong join, the wrong date column or a missing filter all pass
 * the gate. So a second model pass reviews the query adversarially, with one
 * job - name a concrete defect. If it finds one, the answer is downgraded and
 * the reason is surfaced, so the user hears "I'm not confident because X"
 * instead of a wrong number stated as fact.
 */
const REVIEWER = `You are a strict SQL REVIEWER. You see a user's QUESTION, a PostgreSQL query proposed
to answer it, and a sample of its rows. Decide ONLY whether the query faithfully answers the question.
You are not answering the question yourself.

Look for concrete defects:
- wrong date window or wrong date column (mind the business time zone)
- wrong or missing JOIN, or the wrong column for "who" / "owner"
- a status or label used as proof of something it does not prove
- NULL treated as zero, or a WHERE clause that silently drops rows the question wanted
- the wrong aggregate: COUNT vs SUM, per-person vs total, a missing DISTINCT
%HINTS%
Reply in EXACTLY this format:
VERDICT: CORRECT | WRONG | RISKY
REASON: <one sentence naming the defect, or "faithfully answers the question">

Default to CORRECT when you cannot name a concrete defect. WRONG needs a definite defect.
RISKY is for a real ambiguity that could make the number mean something other than what was asked.`;

function sample(rows: Record<string, unknown>[], max = 5, maxLen = 160): string {
  return JSON.stringify(rows.slice(0, max).map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) o[k] = typeof v === 'string' && v.length > maxLen ? `${v.slice(0, maxLen)}…` : v;
    return o;
  }));
}

export function parseVerdict(text: string): { verdict: Verdict; reason: string } {
  const v = /VERDICT:\s*(CORRECT|WRONG|RISKY)/i.exec(text);
  const r = /REASON:\s*(.+)/i.exec(text);
  return {
    verdict: v ? (v[1].toLowerCase() as Verdict) : 'unavailable',
    reason: r ? r[1].trim().slice(0, 300) : '',
  };
}

export async function verifyAnswer(
  complete: Complete,
  question: string,
  sql: string,
  rows: Record<string, unknown>[],
  hints = '',
): Promise<{ verdict: Verdict; reason: string }> {
  try {
    const text = await complete([
      { role: 'system', content: REVIEWER.replace('%HINTS%', hints ? `\nDomain notes:\n${hints.trim()}\n` : '') },
      { role: 'user', content: `QUESTION:\n${question}\n\nSQL:\n${sql}\n\nROW_COUNT: ${rows.length}\nSAMPLE_ROWS:\n${sample(rows)}` },
    ]);
    return parseVerdict(text);
  } catch {
    return { verdict: 'unavailable', reason: 'the verification step could not run' };
  }
}
