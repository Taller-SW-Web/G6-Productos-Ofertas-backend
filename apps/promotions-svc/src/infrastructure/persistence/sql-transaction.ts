import { PromotionsDependencyTimeout } from '../resilience/deadline.js';

export interface SqlClient {
  query(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  release(destroy?: boolean): void;
}

export interface SqlPool {
  connect(): Promise<SqlClient>;
}

export interface TransactionDeadlineOptions {
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
}

function remainingBudgetMs(options?: TransactionDeadlineOptions): number | undefined {
  options?.signal?.throwIfAborted();
  if (options?.deadlineAt === undefined) return undefined;
  const remaining = Math.floor(options.deadlineAt - performance.now());
  if (remaining <= 0) throw new PromotionsDependencyTimeout();
  return remaining;
}

async function connectWithBudget<C extends SqlClient>(
  pool: { connect(): Promise<C> },
  options?: TransactionDeadlineOptions,
): Promise<C> {
  const remaining = remainingBudgetMs(options);
  if (remaining === undefined && !options?.signal) {
    return pool.connect();
  }
  const connectPromise = pool.connect();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && options?.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }
  };
  try {
    const client = await new Promise<C>((resolve, reject) => {
      if (options?.signal) {
        onAbort = () => reject(options.signal!.reason ?? new PromotionsDependencyTimeout());
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (remaining !== undefined) {
        timer = setTimeout(() => {
          reject(new PromotionsDependencyTimeout());
        }, remaining);
      }
      connectPromise.then(
        (c) => {
          settled = true;
          resolve(c);
        },
        (err) => {
          settled = true;
          reject(err);
        },
      );
    });
    if (
      options?.signal?.aborted ||
      (options?.deadlineAt !== undefined && options.deadlineAt - performance.now() <= 0)
    ) {
      client.release(false);
      options?.signal?.throwIfAborted();
      throw new PromotionsDependencyTimeout();
    }
    return client;
  } catch (error) {
    if (!settled) {
      connectPromise.then(
        (c) => c.release(false),
        () => {},
      );
    }
    throw error;
  } finally {
    cleanup();
  }
}

// Both the coupon command processor and Drizzle use this boundary and one pool.
export async function inPromotionsTransaction<T, C extends SqlClient>(
  pool: { connect(): Promise<C> },
  work: (client: C) => Promise<T>,
  readOnly = false,
  options?: TransactionDeadlineOptions,
): Promise<T> {
  const client = await connectWithBudget(pool, options);
  let destroy = false;
  try {
    const remaining = remainingBudgetMs(options);
    await client.query(
      readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN',
    );
    if (remaining !== undefined) {
      const statementMs = Math.min(5000, Math.max(1, remaining));
      const lockMs = Math.min(3000, Math.max(1, remaining));
      await client.query("SELECT set_config('statement_timeout', $1, true)", [
        `${statementMs}ms`,
      ]);
      await client.query("SELECT set_config('lock_timeout', $1, true)", [
        `${lockMs}ms`,
      ]);
    } else {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SET LOCAL lock_timeout = '3s'");
    }
    const result = await work(client);
    remainingBudgetMs(options);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroy = true;
    }
    throw error;
  } finally {
    client.release(destroy);
  }
}
