/** Retry helper for the long scans of the data-correction scripts. */

const TRANSIENT = /ECONNRESET|terminated|fetch failed|socket|ETIMEDOUT|502|503|504|timeout/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a Supabase call, retrying dropped connections and gateway errors. The
 * calls it wraps are reads or idempotent writes, so a retry is safe.
 */
export async function withRetry<T>(
  label: string,
  run: () => PromiseLike<{ data: T; error: { message?: string } | null }>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data, error } = await run();
      if (!error) return data;
      if (attempt >= 6 || !TRANSIENT.test(error.message ?? '')) throw error;
      console.log(`retry ${attempt} ${label}: ${(error.message ?? '').slice(0, 140)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err);
      if (attempt >= 6 || !TRANSIENT.test(msg)) throw err;
      console.log(`retry ${attempt} ${label}: ${msg.slice(0, 140)}`);
    }
    await sleep(1500 * attempt);
  }
}

export function argVal(name: string): string | undefined {
  const pref = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : undefined;
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function forEachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
