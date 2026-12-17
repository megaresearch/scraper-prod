/**
 * Change log for the scripts that correct stored data (#9 of the December
 * 2026 client report): one JSON line per row, with the columns before and
 * after. A dry run writes it too, so the sample can be reviewed before
 * `--apply`.
 *
 * The file holds client data. It goes to `correcciones/` (gitignored); the
 * local environment mounts that folder outside every repo.
 */
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';

export interface ChangeRecord {
  table: string;
  id: number | string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  /** Short reason code, e.g. "bundle_unit_price". */
  reason?: string;
  /** Anything that helps reading the row: chain, EAN, date. */
  context?: Record<string, unknown>;
}

export interface ChangeLog {
  readonly path: string;
  write(record: ChangeRecord): void;
  /** Rows written so far. */
  readonly count: number;
  close(): Promise<void>;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function openChangeLog(
  script: string,
  opts: { apply: boolean; args?: string[]; dir?: string },
): ChangeLog {
  const dir = opts.dir ?? process.env.CORRECCIONES_DIR ?? 'correcciones';
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${script}-${stamp(new Date())}-${opts.apply ? 'apply' : 'prueba'}.jsonl`);
  const out: WriteStream = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  out.write(
    JSON.stringify({
      script,
      mode: opts.apply ? 'apply' : 'dry-run',
      args: opts.args ?? process.argv.slice(2),
      started_at: new Date().toISOString(),
    }) + '\n',
  );
  let count = 0;
  return {
    path,
    get count() {
      return count;
    },
    write(record) {
      count++;
      out.write(JSON.stringify(record) + '\n');
    },
    close() {
      return new Promise((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    },
  };
}
