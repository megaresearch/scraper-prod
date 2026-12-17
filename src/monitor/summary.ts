/**
 * Text of the daily monitoring summary (Telegram).
 *
 * It goes out once a day, with or without findings, right after the day's
 * main run closes, so the review has as much time as possible before the
 * client's extraction. If it had not gone out by the control pass
 * (MONITOR_CRON), that pass sends it and says why: the run did not finish or
 * the send after the run failed. If it does not arrive, the server or the
 * orchestrator is down. It lists the live findings by rule and chain, new
 * ones first, and says when a pass of the day did not run.
 *
 * PURE module: pass.ts loads the data and sends it.
 */

import { MONITOR_RULES, type MonitorRule } from './rules.js';
import type { RunInfo, SummaryTrigger } from './types.js';

/** Telegram allows 4096 characters; the title and the markup take the rest. */
export const SUMMARY_MAX_CHARS = 3500;
const EXAMPLES_PER_RULE = 3;
const EXAMPLE_MAX_CHARS = 160;

export interface SummaryFinding {
  rule_id: string;
  supermarket_id: string | null;
  subject_key: string;
  subject_label: string | null;
  reason: string;
  status: 'open' | 'dismissed' | 'resolved';
  first_day: string;
}

export interface SummaryPass {
  phase: string;
  status: string;
  error: string | null;
}

export interface SummaryInput {
  day: string;
  /** Live findings of every rule (open and dismissed). */
  findings: SummaryFinding[];
  chainName(id: string): string;
  /** Passes of the day, newest first, this one included. */
  passes: SummaryPass[];
  /** What sends it: right after the main run, the control pass, or by hand. */
  trigger: SummaryTrigger;
  /** Set when this pass failed: the summary says the monitoring did not run. */
  failure: string | null;
  dayRuns: RunInfo[] | null;
  /** Titles of the live capture incidents (scrape:<chain>). */
  incidents: string[];
  rules?: readonly MonitorRule[];
}

function shortDay(day: string): string {
  const [, m, d] = day.split('-');
  return `${d}/${m}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Whether the day's main run (not a recovery) closed. Unknown counts as closed. */
function mainRunClosed(runs: RunInfo[] | null): boolean {
  return runs === null || runs.some((r) => !r.isRecovery && r.status === 'completed');
}

/** Why the control pass sends the summary instead of the close of the run. */
function lateLine(runs: RunInfo[] | null): string {
  const main = (runs ?? []).filter((r) => !r.isRecovery);
  if (runs !== null && main.length === 0) {
    return '⚠️ No hay corrida del día: el resumen sale con la pasada de control.';
  }
  if (!mainRunClosed(runs)) {
    return '⚠️ La corrida del día no terminó: el resumen sale con la pasada de control, sin esperarla.';
  }
  return '⚠️ El resumen no salió al cerrar la corrida: sale con la pasada de control.';
}

function runLine(runs: RunInfo[] | null): string | null {
  if (runs === null) return null;
  const main = runs.filter((r) => !r.isRecovery);
  if (runs.some((r) => r.reviewStatus === 'published')) return 'Corrida del día: publicada.';
  if (main.some((r) => r.status === 'running')) return 'Corrida del día: sigue abierta.';
  if (main.some((r) => r.status === 'completed')) return 'Corrida del día: cerrada, sin publicar.';
  return 'Corrida del día: no hay.';
}

export function buildSummaryMessage(input: SummaryInput): { title: string; body: string } {
  const rules = input.rules ?? MONITOR_RULES;
  // Right after the run, the rules only the control pass evaluates (the day
  // not closed) still carry the previous day's verdict: leave them out.
  const notYet = new Set(
    input.trigger === 'run' ? rules.filter((r) => !r.meta.phases.includes('run')).map((r) => r.meta.id) : [],
  );
  const findings = input.findings.filter((f) => !notYet.has(f.rule_id));
  const open = findings.filter((f) => f.status === 'open');
  const dismissed = findings.filter((f) => f.status === 'dismissed').length;
  const freshCount = open.filter((f) => f.first_day === input.day).length;
  const title = `Monitoreo del ${shortDay(input.day)}: ${freshCount} nuevos, ${open.length} abiertos`;

  const lines: string[] = [];
  lines.push(`Nuevos hoy: ${freshCount}. Abiertos: ${open.length}. Descartados ("Está bien"): ${dismissed}.`);
  const late = input.trigger === 'cron' ? lateLine(input.dayRuns) : null;
  const runs = runLine(input.dayRuns);
  // When the run did not close, the late line already says how it is.
  if (runs && !(late && !mainRunClosed(input.dayRuns))) lines.push(runs);

  if (input.trigger === 'run') {
    // This pass is the one at the close of the run.
    if (input.failure) lines.push(`⚠️ La pasada al cerrar la corrida falló: ${clip(input.failure, 200)}`);
  } else {
    if (late) lines.push(late);
    if (input.failure) lines.push(`⚠️ El monitoreo no corrió: ${clip(input.failure, 200)}`);
    const runPasses = input.passes.filter((p) => p.phase === 'run');
    if (runPasses.length === 0) {
      // A run that did not close had no pass yet: the line above says so.
      if (mainRunClosed(input.dayRuns)) lines.push('⚠️ No hubo pasada del monitoreo al cerrar la corrida.');
    } else if (runPasses[0]!.status === 'failed') {
      lines.push(`⚠️ La pasada al cerrar la corrida falló: ${clip(runPasses[0]!.error ?? 'sin detalle', 200)}`);
    }
  }

  const byRule = (list: SummaryFinding[]) =>
    rules
      .map((rule) => ({ rule, mine: list.filter((f) => f.rule_id === rule.meta.id) }))
      .filter(({ mine }) => mine.length > 0);
  const chainCounts = (mine: SummaryFinding[]) => {
    const byChain = new Map<string, number>();
    for (const f of mine) {
      const name = f.supermarket_id ? input.chainName(f.supermarket_id) : 'todas';
      byChain.set(name, (byChain.get(name) ?? 0) + 1);
    }
    return [...byChain.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, n]) => `${name} ${n}`)
      .join(', ');
  };
  const counts = (heading: string, list: SummaryFinding[]) => {
    if (list.length === 0) return;
    lines.push('', heading);
    for (const { rule, mine } of byRule(list)) {
      const flag = rule.meta.notify === 'immediate' ? ' (al momento)' : '';
      lines.push(`▸ ${rule.meta.title}${flag}: ${chainCounts(mine)}`);
    }
  };

  const fresh = open.filter((f) => f.first_day === input.day);
  if (open.length === 0) {
    lines.push('', 'Sin hallazgos abiertos.');
  } else {
    // Counts first, so a long day only loses examples when it is cut.
    counts('NUEVOS', fresh);
    counts('SIGUEN ABIERTOS', open.filter((f) => f.first_day !== input.day));
    if (fresh.length > 0) {
      lines.push('', 'EJEMPLOS DE LOS NUEVOS');
      for (const { rule, mine } of byRule(fresh)) {
        lines.push(`▸ ${rule.meta.title}`);
        for (const f of mine.slice(0, EXAMPLES_PER_RULE)) {
          const chain = f.supermarket_id ? input.chainName(f.supermarket_id) : null;
          const who =
            f.subject_label && f.subject_key !== 'chain' && f.subject_label !== chain
              ? `${f.subject_label}${chain ? ` (${chain})` : ''}: `
              : chain
                ? `${chain}: `
                : '';
          lines.push(`   · ${clip(`${who}${f.reason}`, EXAMPLE_MAX_CHARS)}`);
        }
      }
    }
  }

  if (input.incidents.length > 0) {
    lines.push('', `Incidentes de captura abiertos: ${input.incidents.join('; ')}.`);
  }
  lines.push('', 'Detalle y "Está bien": panel, Publicación, Controles del día.');

  let body = lines.join('\n');
  if (body.length > SUMMARY_MAX_CHARS) {
    body = `${body.slice(0, SUMMARY_MAX_CHARS - 40).replace(/\n[^\n]*$/, '')}\n… (sigue en el panel)`;
  }
  return { title, body };
}
