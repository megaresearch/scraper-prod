import { describe, expect, it } from 'vitest';
import { buildSummaryMessage, SUMMARY_MAX_CHARS, type SummaryFinding, type SummaryInput } from './summary.js';

const DAY = '2026-11-20';
const names: Record<string, string> = { carrefour: 'Carrefour', maxiconsumo: 'Maxiconsumo' };

function finding(over: Partial<SummaryFinding>): SummaryFinding {
  return {
    rule_id: 'card_in_promo1',
    supermarket_id: 'carrefour',
    subject_key: '7700000000001',
    subject_label: 'Limpiador Brisa 900 ml',
    reason: 'Promoción_1 trae una promoción de tarjeta: "Tarjeta X 15%"',
    status: 'open',
    first_day: DAY,
    ...over,
  };
}

function input(over: Partial<SummaryInput>): SummaryInput {
  return {
    day: DAY,
    findings: [],
    chainName: (id) => names[id] ?? id,
    passes: [{ phase: 'run', status: 'ok', error: null }],
    trigger: 'run',
    failure: null,
    dayRuns: [{ id: 'r1', status: 'completed', reviewStatus: 'published', isRecovery: false, startedAt: `${DAY}T09:00:00Z` }],
    incidents: [],
    ...over,
  };
}

describe('buildSummaryMessage', () => {
  it('goes out with nothing found, saying so', () => {
    const { title, body } = buildSummaryMessage(input({}));
    expect(title).toBe('Monitoreo del 20/11: 0 nuevos, 0 abiertos');
    expect(body).toContain('Sin hallazgos abiertos.');
    expect(body).toContain('Corrida del día: publicada.');
    expect(body).not.toContain('⚠️');
  });

  it('puts the new findings first, by rule and chain, with examples', () => {
    const { title, body } = buildSummaryMessage(
      input({
        findings: [
          finding({}),
          finding({ subject_key: '7700000000002', subject_label: 'Limpiador Lavanda 900 ml' }),
          finding({
            rule_id: 'duplicate_mappings',
            supermarket_id: 'maxiconsumo',
            subject_key: '7700000000003',
            subject_label: 'Desodorante de ambiente 360 ml',
            reason: '2 mapeos web activos',
            first_day: '2026-11-18',
          }),
          finding({ status: 'dismissed', subject_key: '7700000000004' }),
        ],
      }),
    );
    expect(title).toBe('Monitoreo del 20/11: 2 nuevos, 3 abiertos');
    const nuevos = body.indexOf('NUEVOS');
    const siguen = body.indexOf('SIGUEN ABIERTOS');
    expect(nuevos).toBeGreaterThan(-1);
    expect(siguen).toBeGreaterThan(nuevos);
    expect(body).toContain('Tarjeta o fidelidad en Promoción_1: Carrefour 2');
    expect(body).toContain('Limpiador Brisa 900 ml (Carrefour): Promoción_1 trae');
    const ejemplos = body.indexOf('EJEMPLOS DE LOS NUEVOS');
    expect(ejemplos).toBeGreaterThan(siguen);
    expect(body.slice(siguen, ejemplos)).toContain('Dos mapeos: Maxiconsumo 1');
    expect(body).toContain('Descartados ("Está bien"): 1.');
  });

  it('says when the pass failed or the run pass is missing', () => {
    const failed = buildSummaryMessage(input({ trigger: 'manual', failure: 'timeout', passes: [] })).body;
    expect(failed).toContain('⚠️ El monitoreo no corrió: timeout');
    expect(failed).toContain('No hubo pasada del monitoreo al cerrar la corrida');

    const runFailed = buildSummaryMessage(
      input({ trigger: 'manual', passes: [{ phase: 'run', status: 'failed', error: 'db down' }] }),
    ).body;
    expect(runFailed).toContain('La pasada al cerrar la corrida falló: db down');

    // Sent right after the run, the failure is that pass's, said once.
    const afterRun = buildSummaryMessage(
      input({ failure: 'db down', passes: [{ phase: 'run', status: 'failed', error: 'db down' }] }),
    ).body;
    expect(afterRun.match(/falló: db down/g)).toHaveLength(1);
    expect(afterRun).not.toContain('El monitoreo no corrió');
  });

  it('right after the run, says it closed and leaves out the control-pass rules', () => {
    const { title, body } = buildSummaryMessage(
      input({
        dayRuns: [{ id: 'r1', status: 'completed', reviewStatus: 'pending_review', isRecovery: false, startedAt: `${DAY}T09:00:00Z` }],
        findings: [
          finding({ rule_id: 'day_not_closed', supermarket_id: null, subject_key: 'daily-run', first_day: '2026-11-19' }),
        ],
      }),
    );
    expect(body).toContain('Corrida del día: cerrada, sin publicar.');
    expect(title).toBe('Monitoreo del 20/11: 0 nuevos, 0 abiertos');
    expect(body).not.toContain('⚠️');
  });

  it('from the control pass, says why it goes out late', () => {
    const run = (status: string, isRecovery = false) => ({
      id: `r-${status}-${isRecovery}`,
      status,
      reviewStatus: 'pending_review',
      isRecovery,
      startedAt: `${DAY}T09:00:00Z`,
    });
    const notFinished = buildSummaryMessage(input({ trigger: 'cron', passes: [], dayRuns: [run('running')] })).body;
    expect(notFinished).toContain('⚠️ La corrida del día no terminó');
    expect(notFinished).not.toContain('No hubo pasada del monitoreo al cerrar la corrida');
    expect(notFinished).not.toContain('Corrida del día: sigue abierta.');

    const none = buildSummaryMessage(input({ trigger: 'cron', passes: [], dayRuns: [run('completed', true)] })).body;
    expect(none).toContain('⚠️ No hay corrida del día');

    const sendFailed = buildSummaryMessage(input({ trigger: 'cron', dayRuns: [run('completed')] })).body;
    expect(sendFailed).toContain('⚠️ El resumen no salió al cerrar la corrida');
    expect(sendFailed).toContain('Corrida del día: cerrada, sin publicar.');

    // The control-pass rules count again.
    const late = buildSummaryMessage(
      input({
        trigger: 'cron',
        findings: [finding({ rule_id: 'day_not_closed', supermarket_id: null, subject_key: 'daily-run' })],
      }),
    );
    expect(late.title).toBe('Monitoreo del 20/11: 1 nuevos, 1 abiertos');
  });

  it('lists the open capture incidents and stays under the Telegram limit', () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      finding({ subject_key: `77000000${String(i).padStart(5, '0')}`, subject_label: `Producto ${i}` }),
    );
    const { body } = buildSummaryMessage(input({ findings: many, incidents: ['Coto: caída'] }));
    expect(body.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(body).toContain('Tarjeta o fidelidad en Promoción_1: Carrefour 300');
    const short = buildSummaryMessage(input({ incidents: ['Coto: caída'] })).body;
    expect(short).toContain('Incidentes de captura abiertos: Coto: caída.');
  });
});
