/**
 * Test-only: an in-memory stand-in for the Supabase client of src/shared/db.ts,
 * for tests that walk several tables (the publication, the run family, the
 * flag route). Nothing in the app imports it.
 *
 * It covers the query builder calls the code uses: select (with `alias:a->>b`
 * columns; embedded joins are returned as stored on the row), eq / neq / in /
 * gt / gte / lt / lte / is / not, order, range, limit, maybeSingle / single,
 * insert and update (with an optional select). `a->>b` reads key `b` of the
 * JSON column `a`, as text. Every write is recorded in `writes`.
 *
 *   const fake = await vi.hoisted(async () =>
 *     (await import('../shared/testing/fakeDb.js')).createFakeDb());
 *   vi.mock('../shared/db.js', () => fake.module);
 */

export type Row = Record<string, unknown>;

type Filter = (row: Row) => boolean;

export interface Write {
  table: string;
  op: 'insert' | 'update';
  rows: Row[];
  payload?: Row;
}

export interface FakeDb {
  tables: Record<string, Row[]>;
  writes: Write[];
  /** Clears the tables and the writes. */
  reset(tables?: Record<string, Row[]>): void;
  /** What `vi.mock('…/shared/db.js', () => fake.module)` should return. */
  module: {
    db: { from(table: string): unknown };
    fetchAllPages: typeof fetchAllPages;
    fetchInChunks: typeof fetchInChunks;
    PG_IN_CHUNK_SIZE: number;
    PG_PAGE_SIZE: number;
  };
}

const PG_IN_CHUNK_SIZE = 200;
const PG_PAGE_SIZE = 1000;

type QueryResult<T> = PromiseLike<{ data: T[] | null; error: unknown }>;

async function fetchInChunks<T>(ids: string[], runChunk: (chunk: string[]) => QueryResult<T>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += PG_IN_CHUNK_SIZE) {
    const { data, error } = await runChunk(ids.slice(i, i + PG_IN_CHUNK_SIZE));
    if (error) throw error;
    if (data) out.push(...data);
  }
  return out;
}

async function fetchAllPages<T>(runPage: (from: number, to: number) => QueryResult<T>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PG_PAGE_SIZE) {
    const { data, error } = await runPage(from, from + PG_PAGE_SIZE - 1);
    if (error) throw error;
    const batch = data ?? [];
    out.push(...batch);
    if (batch.length < PG_PAGE_SIZE) break;
  }
  return out;
}

/** `col` or `col->>key` (text), as PostgREST reads it. */
function read(row: Row, path: string): unknown {
  const [col, key] = path.split('->>') as [string, string | undefined];
  const value = row[col.trim()];
  if (key === undefined) return value;
  if (value == null || typeof value !== 'object') return null;
  const inner = (value as Row)[key.trim()];
  return inner == null ? null : typeof inner === 'object' ? JSON.stringify(inner) : String(inner);
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' || typeof b === 'number') return Number(a) - Number(b);
  const sa = String(a);
  const sb = String(b);
  const da = Date.parse(sa);
  const db = Date.parse(sb);
  if (/^\d{4}-\d{2}-\d{2}/.test(sa) && /^\d{4}-\d{2}-\d{2}/.test(sb) && !Number.isNaN(da) && !Number.isNaN(db)) {
    return da - db;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function same(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null;
  return String(a) === String(b);
}

/** Top-level comma split of a select list, keeping `( … )` groups together. */
function splitColumns(columns: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of columns) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function project(row: Row, columns: string | undefined): Row {
  if (!columns || columns.trim() === '*') return { ...row };
  const out: Row = { ...row };
  for (const token of splitColumns(columns)) {
    if (token.includes('(')) continue; // embedded join: kept as stored on the row
    const colon = token.indexOf(':');
    if (colon < 0) continue;
    const alias = token.slice(0, colon).trim();
    out[alias] = read(row, token.slice(colon + 1).trim());
  }
  return out;
}

export function createFakeDb(initial: Record<string, Row[]> = {}): FakeDb {
  const tables: Record<string, Row[]> = { ...initial };
  const writes: Write[] = [];
  const nextId = new Map<string, number>();

  function from(table: string) {
    const filters: Filter[] = [];
    let columns: string | undefined;
    let orderBy: { col: string; ascending: boolean } | undefined;
    let range: [number, number] | undefined;
    let limit: number | undefined;
    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: Row | Row[] | undefined;
    let returning = false;

    const rowsOf = (): Row[] => (tables[table] ??= []);

    function matched(): Row[] {
      let rows = rowsOf().filter((r) => filters.every((f) => f(r)));
      if (orderBy) {
        const { col, ascending } = orderBy;
        rows = [...rows].sort((a, b) => (ascending ? 1 : -1) * compare(read(a, col), read(b, col)));
      }
      if (range) rows = rows.slice(range[0], range[1] + 1);
      if (limit !== undefined) rows = rows.slice(0, limit);
      return rows;
    }

    function run(): { data: unknown; error: null; count: number | null } {
      if (mode === 'insert') {
        const list = (Array.isArray(payload) ? payload : [payload!]).map((r) => {
          const row = { ...r };
          if (row.id === undefined) {
            const n = (nextId.get(table) ?? 1000) + 1;
            nextId.set(table, n);
            row.id = n;
          }
          return row;
        });
        rowsOf().push(...list);
        writes.push({ table, op: 'insert', rows: list });
        return { data: returning ? list.map((r) => project(r, columns)) : null, error: null, count: list.length };
      }
      if (mode === 'update') {
        const hits = rowsOf().filter((r) => filters.every((f) => f(r)));
        for (const r of hits) Object.assign(r, payload as Row);
        writes.push({ table, op: 'update', rows: hits.map((r) => ({ ...r })), payload: payload as Row });
        return { data: returning ? hits.map((r) => project(r, columns)) : null, error: null, count: hits.length };
      }
      const rows = matched().map((r) => project(r, columns));
      return { data: rows, error: null, count: rows.length };
    }

    const q = {
      select(cols?: string) {
        columns = cols;
        if (mode !== 'select') returning = true;
        return q;
      },
      insert(rows: Row | Row[]) {
        mode = 'insert';
        payload = rows;
        return q;
      },
      update(values: Row) {
        mode = 'update';
        payload = values;
        return q;
      },
      eq(col: string, value: unknown) {
        filters.push((r) => same(read(r, col), value));
        return q;
      },
      neq(col: string, value: unknown) {
        filters.push((r) => !same(read(r, col), value));
        return q;
      },
      in(col: string, values: unknown[]) {
        filters.push((r) => values.some((v) => same(read(r, col), v)));
        return q;
      },
      gt(col: string, value: unknown) {
        filters.push((r) => read(r, col) != null && compare(read(r, col), value) > 0);
        return q;
      },
      gte(col: string, value: unknown) {
        filters.push((r) => read(r, col) != null && compare(read(r, col), value) >= 0);
        return q;
      },
      lt(col: string, value: unknown) {
        filters.push((r) => read(r, col) != null && compare(read(r, col), value) < 0);
        return q;
      },
      lte(col: string, value: unknown) {
        filters.push((r) => read(r, col) != null && compare(read(r, col), value) <= 0);
        return q;
      },
      is(col: string, value: null) {
        filters.push((r) => (value === null ? read(r, col) == null : read(r, col) === value));
        return q;
      },
      not(col: string, op: string, value: unknown) {
        if (op === 'is' && value === null) filters.push((r) => read(r, col) != null);
        else if (op === 'in') {
          const list = String(value).replace(/^\(|\)$/g, '').split(',').map((s) => s.trim());
          filters.push((r) => !list.includes(String(read(r, col))));
        } else throw new Error(`fakeDb: not(${op}) unsupported`);
        return q;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderBy = { col, ascending: opts?.ascending ?? true };
        return q;
      },
      range(a: number, b: number) {
        range = [a, b];
        return q;
      },
      limit(n: number) {
        limit = n;
        return q;
      },
      async maybeSingle() {
        const { data } = run();
        const rows = (data as Row[] | null) ?? [];
        return { data: rows[0] ?? null, error: null };
      },
      async single() {
        const { data } = run();
        const rows = (data as Row[] | null) ?? [];
        if (rows.length !== 1) return { data: null, error: { message: `expected 1 row, got ${rows.length}` } };
        return { data: rows[0], error: null };
      },
      then<T>(resolve: (v: ReturnType<typeof run>) => T, reject?: (e: unknown) => T) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };
    return q;
  }

  return {
    tables,
    writes,
    reset(next = {}) {
      for (const key of Object.keys(tables)) delete tables[key];
      Object.assign(tables, structuredClone(next));
      writes.length = 0;
      nextId.clear();
    },
    module: {
      db: { from },
      fetchAllPages,
      fetchInChunks,
      PG_IN_CHUNK_SIZE,
      PG_PAGE_SIZE,
    },
  };
}
