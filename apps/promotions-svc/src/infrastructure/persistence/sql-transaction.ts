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

type AcquireState = 'WAITING' | 'ABANDONED' | 'DELIVERED';

export async function configureStatementBudget(
  client: SqlClient,
  options?: TransactionDeadlineOptions,
): Promise<void> {
  const remaining = remainingBudgetMs(options);
  if (remaining !== undefined) {
    const statementMs = Math.min(5000, remaining);
    const lockMs = Math.min(3000, remaining);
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
  let state: AcquireState = 'WAITING';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (onAbort && options?.signal) {
      options.signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
    }
  };

  return new Promise<C>((resolve, reject) => {
    const abandon = (err: unknown) => {
      if (state !== 'WAITING') return;
      state = 'ABANDONED';
      cleanup();
      reject(err);
    };

    if (options?.signal) {
      onAbort = () =>
        abandon(options.signal!.reason ?? new PromotionsDependencyTimeout());
      if (options.signal.aborted) {
        abandon(options.signal.reason ?? new PromotionsDependencyTimeout());
        connectPromise.then(
          (c) => c.release(false),
          () => {},
        );
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (remaining !== undefined) {
      timer = setTimeout(() => {
        abandon(new PromotionsDependencyTimeout());
      }, remaining);
    }

    connectPromise.then(
      (client) => {
        if (state !== 'WAITING') {
          client.release(false);
          return;
        }
        if (
          options?.signal?.aborted ||
          (options?.deadlineAt !== undefined &&
            options.deadlineAt - performance.now() <= 0)
        ) {
          state = 'ABANDONED';
          cleanup();
          client.release(false);
          reject(
            options?.signal?.aborted
              ? options.signal.reason ?? new PromotionsDependencyTimeout()
              : new PromotionsDependencyTimeout(),
          );
          return;
        }
        state = 'DELIVERED';
        cleanup();
        resolve(client);
      },
      (err) => {
        if (state !== 'WAITING') return;
        state = 'ABANDONED';
        cleanup();
        reject(err);
      },
    );
  });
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
  let released = false;
  try {
    remainingBudgetMs(options);
    await client.query(
      readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN',
    );
    await configureStatementBudget(client, options);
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
    if (!released) {
      released = true;
      client.release(destroy);
    }
  }
}
