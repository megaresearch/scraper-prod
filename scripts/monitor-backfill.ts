/**
 * The monitoring over a range of days, without notifying (docs/MONITOREO.md).
 * Reads each day as the client got it (client_base: run-less rows and
 * published runs) and runs the 'backfill' rules: everything but the ones that
 * only make sense live (day not closed, bank promotions in zero).
 *
 * Dry run (default): nothing is written. Prints, by rule and chain, how many
 * findings would open (the days of one subject are one finding, as the store
 * keeps them: a gap shorter than reopenWithinDays does not split it), how
 * many products they cover and how many finding-days they add up to.
 *
 * --apply: one 'backfill' pass per day, oldest first, into monitor_passes and
 * monitor_findings, as the daily passes would have left them (a finding that
 * repeats adds a day; one that stops is resolved). No alerts, no Telegram.
 *
 *   npx tsx --env-file=.env scripts/monitor-backfill.ts --from=YYYY-MM-DD --to=YYYY-MM-DD
 *     [--rules=a,b] [--show=<rule>|all] [--ean=<ean>] [--apply]
 *
 * --show lists the findings of one rule (or all) with their days and reason;
 * --ean narrows that list to one product.
 *
 * Thresholds: the same as the daily passes, the database settings
 * (monitor_settings: the price rules edited from the panel) over the code
 * defaults of src/monitor/thresholds.ts, read once at the start and printed.
 * To try other price thresholds, change them in the panel (or the table of a
 * local copy) and run the dry run again.
 */
import { db } from '../src/shared/db.js';
import { MONITOR_RULES, evaluateRules, findingKey, monitorRulesVersion } from '../src/monitor/rules.js';
import { addDays, loadMonitorInput, newLoaderCache } from '../src/monitor/load.js';
import { loadMonitorThresholds } from '../src/monitor/settingsStore.js';
import { MONITOR_SETTING_KEYS } from '../src/monitor/settings.js';
import { runMonitorPass } from '../src/monitor/pass.js';
import type { FindingDraft } from '../src/monitor/types.js';

function arg(name: string): string | undefined {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  const next = i >= 0 ? process.argv[i + 1] : undefined;
  return next && !next.startsWith('--') ? next : undefined;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const from = arg('from');
const to = arg('to') ?? from;
const apply = process.argv.includes('--apply');
const show = arg('show');
const eanFilter = arg('ean');
const rulesArg = arg('rules');

if (!from || !to || !DAY_RE.test(from) || !DAY_RE.test(to) || from > to) {
  console.error('usage: monitor-backfill.ts --from=YYYY-MM-DD --to=YYYY-MM-DD [--rules=a,b] [--show=<rule>|all] [--ean=<ean>] [--apply]');
  process.exit(1);
}
const knownRules = new Set(MONITOR_RULES.map((r) => r.meta.id));
const only = rulesArg ? new Set(rulesArg.split(',').map((s) => s.trim()).filter(Boolean)) : undefined;
for (const id of only ?? []) {
  if (!knownRules.has(id)) {
    console.error(`unknown rule "${id}". Rules: ${[...knownRules].join(', ')}`);
    process.exit(1);
  }
}

function days(a: string, b: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${a}T00:00:00Z`); d.toISOString().slice(0, 10) <= b; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * One finding as the daily passes would have kept it: the days of the same
 * key, with gaps of less than reopenWithinDays (the store reopens those).
 */
interface Episode {
  draft: FindingDraft;
  firstDay: string;
  lastDay: string;
  days: number;
}

async function main(): Promise<void> {
  const range = days(from!, to!);
  const cache = newLoaderCache();
  const episodes: Episode[] = [];
  const live = new Map<string, Episode>();
  const resolved = new Map<string, Episode>();
  const { data: chains, error } = await db.from('supermarkets').select('id, name');
  if (error) throw error;
  const chainNames = new Map((chains ?? []).map((c) => [c.id as string, c.name as string]));
  const skippedEver = new Set<string>();
  const errors: string[] = [];

  // One read for the whole range: every day is judged with the same thresholds.
  const { thresholds, settings } = await loadMonitorThresholds();

  console.log(`monitor backfill ${from} → ${to} (${range.length} days)${apply ? ' --apply' : ' (dry run)'}`);
  for (const key of MONITOR_SETTING_KEYS) {
    const s = settings[key];
    const values = Object.entries(s.value).map(([k, v]) => `${k}=${String(v)}`).join(' ');
    const origin =
      s.source === 'db'
        ? `database, saved ${s.updatedAt ?? '?'} by ${s.updatedBy ?? 'the seed'}`
        : `CODE DEFAULTS, ${s.problem?.code}: ${s.problem?.detail}`;
    console.log(`thresholds ${key}: ${values} (${origin})`);
  }
  console.log(`rules version ${monitorRulesVersion(thresholds)}`);
  for (const day of range) {
    const started = Date.now();
    let findings: FindingDraft[];
    let evaluated: string[];
    if (apply) {
      const out = await runMonitorPass({ phase: 'backfill', day, cache, thresholds, ...(only ? { only } : {}) });
      findings = out.result.findings;
      evaluated = out.result.evaluated;
      out.result.skipped.forEach((id) => skippedEver.add(id));
      out.result.errors.forEach((e) => errors.push(`${day} ${e.ruleId}: ${e.message}`));
      console.log(
        `${day}: ${findings.length} findings, ${out.stored.opened.length} opened, ${out.stored.reopened} reopened, ${out.stored.resolved.length} resolved (${Date.now() - started} ms)`,
      );
    } else {
      const input = await loadMonitorInput({ day, mode: 'historical', phase: 'backfill', thresholds, cache });
      const result = evaluateRules(input, { phase: 'backfill', thresholds, ...(only ? { only } : {}) });
      findings = result.findings;
      evaluated = result.evaluated;
      result.skipped.forEach((id) => skippedEver.add(id));
      result.errors.forEach((e) => errors.push(`${day} ${e.ruleId}: ${e.message}`));
      console.log(`${day}: ${input.rows.length} client rows, ${findings.length} findings (${Date.now() - started} ms)`);
    }

    const seen = new Set<string>();
    for (const draft of findings) {
      const key = findingKey(draft);
      seen.add(key);
      let ep = live.get(key);
      const back = resolved.get(key);
      if (!ep && back && back.lastDay >= addDays(day, -thresholds.reopenWithinDays)) {
        ep = back;
        live.set(key, back);
        resolved.delete(key);
      }
      if (ep) {
        ep.draft = draft;
        ep.lastDay = day;
        ep.days += 1;
      } else {
        const fresh: Episode = { draft, firstDay: day, lastDay: day, days: 1 };
        live.set(key, fresh);
        episodes.push(fresh);
      }
    }
    // Same as the store: a finding of an evaluated rule that did not come back is resolved.
    const ran = new Set(evaluated);
    for (const [key, ep] of live) {
      if (!seen.has(key) && ran.has(ep.draft.ruleId)) {
        live.delete(key);
        resolved.set(key, ep);
      }
    }
  }

  const chain = (id: string | null) => (id ? (chainNames.get(id) ?? id) : 'todas');
  console.log('\nBy rule and chain (findings as the store keeps them; subjects = distinct products or chains):');
  for (const rule of MONITOR_RULES) {
    const mine = episodes.filter((e) => e.draft.ruleId === rule.meta.id);
    if (mine.length === 0) {
      if (!skippedEver.has(rule.meta.id) || (only && only.has(rule.meta.id))) {
        console.log(`  ${rule.meta.id}: 0`);
      }
      continue;
    }
    const subjects = new Set(mine.map((e) => `${e.draft.supermarketId}|${e.draft.subjectKey}`));
    const findingDays = mine.reduce((n, e) => n + e.days, 0);
    console.log(`  ${rule.meta.id}: ${mine.length} findings, ${subjects.size} subjects, ${findingDays} finding-days`);
    const byChain = new Map<string, Episode[]>();
    for (const e of mine) {
      const name = chain(e.draft.supermarketId);
      byChain.set(name, [...(byChain.get(name) ?? []), e]);
    }
    for (const [name, list] of [...byChain.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const subj = new Set(list.map((e) => e.draft.subjectKey)).size;
      console.log(`      ${name}: ${list.length} findings, ${subj} subjects, ${list.reduce((n, e) => n + e.days, 0)} days`);
    }
  }
  const notRun = MONITOR_RULES.map((r) => r.meta.id).filter(
    (id) => skippedEver.has(id) && !episodes.some((e) => e.draft.ruleId === id) && (!only || only.has(id)),
  );
  if (notRun.length > 0) console.log(`  not run in a backfill (live only or input missing): ${notRun.join(', ')}`);

  if (show) {
    console.log(`\nFindings${show === 'all' ? '' : ` of ${show}`}${eanFilter ? ` for EAN ${eanFilter}` : ''}:`);
    for (const e of episodes) {
      if (show !== 'all' && e.draft.ruleId !== show) continue;
      if (eanFilter && e.draft.ean !== eanFilter) continue;
      console.log(
        `  [${e.draft.ruleId}] ${chain(e.draft.supermarketId)} · ${e.draft.subjectLabel ?? e.draft.subjectKey} · ${e.firstDay}…${e.lastDay} (${e.days} d) · ${e.draft.reason}`,
      );
    }
  }
  if (errors.length > 0) {
    console.log(`\nRule errors (${errors.length}):`);
    errors.slice(0, 20).forEach((e) => console.log(`  ${e}`));
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
