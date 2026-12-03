import { inPromotionsTransaction, type SqlClient } from './sql-transaction.js';

describe('Promotions transaction failure handling', () => {
  function fixture(fail: (statement: string) => boolean) {
    const queries: string[] = [];
    const release = vi.fn();
    const client: SqlClient = {
      query: async (statement) => {
        queries.push(statement);
        if (fail(statement)) throw new Error('synthetic-driver-failure');
        return { rows: [] };
      },
      release,
    };
    return { pool: { connect: async () => client }, queries, release };
  }

  it('rolls back a deferred constraint failure at commit and releases the connection', async () => {
    const f = fixture((statement) => statement === 'COMMIT');
    await expect(
      inPromotionsTransaction(f.pool, async (client) => {
        await client.query('business-write');
      }),
    ).rejects.toThrow('synthetic-driver-failure');
    expect(f.queries.slice(-3)).toEqual([
      'business-write',
      'COMMIT',
      'ROLLBACK',
    ]);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('destroys a connection if rollback fails, while preserving the original failure', async () => {
    const f = fixture((statement) => statement === 'ROLLBACK');
    const original = new Error('original');
    await expect(
      inPromotionsTransaction(f.pool, async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    expect(f.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('releases the client when BEGIN fails and never invokes business work', async () => {
    const f = fixture((statement) => statement === 'BEGIN');
    const work = vi.fn();
    await expect(inPromotionsTransaction(f.pool, work)).rejects.toThrow(
      'synthetic-driver-failure',
    );
    expect(work).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it('does not reuse or release a connection it failed to acquire', async () => {
    const f = fixture(() => false);
    const pool = {
      connect: async (): Promise<SqlClient> => {
        throw new Error('acquire-failed');
      },
    };
    await expect(
      inPromotionsTransaction(pool, async () => undefined),
    ).rejects.toThrow('acquire-failed');
    expect(f.release).not.toHaveBeenCalled();
  });
});

describe('inPromotionsTransaction deadline & connection state machine (P0-03/P0-04)', () => {
  const makeClient = (onQuery?: (sql: string, values?: unknown[]) => void) => {
    let releaseCount = 0;
    let destroyFlag: boolean | undefined;
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    return {
      client: {
        async query(sql: string, values?: unknown[]) {
          queries.push({ sql, values });
          onQuery?.(sql, values);
          return { rows: [] };
        },
        release(destroy?: boolean) {
          releaseCount++;
          destroyFlag = destroy;
        },
      },
      get releaseCount() {
        return releaseCount;
      },
      get destroyFlag() {
        return destroyFlag;
      },
      queries,
    };
  };

  it('1. acquires normally within budget and releases exactly once', async () => {
    const mock = makeClient();
    const pool = { connect: async () => mock.client };
    const res = await inPromotionsTransaction(
      pool,
      async () => 'ok',
      true,
      { deadlineAt: performance.now() + 2000 },
    );
    expect(res).toBe('ok');
    expect(mock.releaseCount).toBe(1);
    expect(mock.destroyFlag).toBe(false);
    expect(mock.queries.some((q) => q.sql.includes('set_config'))).toBe(true);
    expect(mock.queries.at(-1)?.sql).toBe('COMMIT');
  });

  it('2. rejects immediately on cancellation before acquire without calling connect', async () => {
    let connectCalled = false;
    const pool = {
      connect: async () => {
        connectCalled = true;
        return makeClient().client;
      },
    };
    const ac = new AbortController();
    ac.abort(new Error('CLIENT_GONE'));
    await expect(
      inPromotionsTransaction(pool, async () => 'x', true, {
        signal: ac.signal,
        deadlineAt: performance.now() + 2000,
      }),
    ).rejects.toThrow('CLIENT_GONE');
    expect(connectCalled).toBe(false);
  });

  it('3. rejects on timeout before acquire and releases late-resolving client', async () => {
    const mock = makeClient();
    let resolveConnect!: (c: typeof mock.client) => void;
    const pool = {
      connect: () =>
        new Promise<typeof mock.client>((resolve) => {
          resolveConnect = resolve;
        }),
    };
    await expect(
      inPromotionsTransaction(pool, async () => 'x', true, {
        deadlineAt: performance.now() + 20,
      }),
    ).rejects.toThrow('PROMOTIONS_DEPENDENCY_TIMEOUT');
    resolveConnect(mock.client);
    await new Promise((r) => setTimeout(r, 10));
    expect(mock.releaseCount).toBe(1);
    expect(mock.queries).toHaveLength(0);
  });

  it('4 & 5. releases late acquisition after abort and consumes late pool rejection', async () => {
    const mock = makeClient();
    let resolveConnect!: (c: typeof mock.client) => void;
    const ac = new AbortController();
    const pool1 = {
      connect: () =>
        new Promise<typeof mock.client>((resolve) => {
          resolveConnect = resolve;
        }),
    };
    const p1 = inPromotionsTransaction(pool1, async () => 'x', true, {
      signal: ac.signal,
      deadlineAt: performance.now() + 2000,
    });
    ac.abort(new Error('ABORTED'));
    await expect(p1).rejects.toThrow('ABORTED');
    resolveConnect(mock.client);
    await new Promise((r) => setTimeout(r, 10));
    expect(mock.releaseCount).toBe(1);

    let rejectConnect!: (e: Error) => void;
    const ac2 = new AbortController();
    const pool2 = {
      connect: () =>
        new Promise<typeof mock.client>((_resolve, reject) => {
          rejectConnect = reject;
        }),
    };
    const p2 = inPromotionsTransaction(pool2, async () => 'x', true, {
      signal: ac2.signal,
      deadlineAt: performance.now() + 2000,
    });
    ac2.abort(new Error('ABORTED_2'));
    await expect(p2).rejects.toThrow('ABORTED_2');
    rejectConnect(new Error('LATE_POOL_ERROR'));
    await new Promise((r) => setTimeout(r, 10));
  });

  it('7, 8, 9, 10. rolls back on error, destroys on failed rollback, releases once, and skips COMMIT after expiry', async () => {
    const mockOk = makeClient();
    await expect(
      inPromotionsTransaction(
        { connect: async () => mockOk.client },
        async () => {
          throw new Error('WORK_FAIL');
        },
        true,
        { deadlineAt: performance.now() + 2000 },
      ),
    ).rejects.toThrow('WORK_FAIL');
    expect(mockOk.queries.some((q) => q.sql === 'ROLLBACK')).toBe(true);
    expect(mockOk.queries.some((q) => q.sql === 'COMMIT')).toBe(false);
    expect(mockOk.releaseCount).toBe(1);
    expect(mockOk.destroyFlag).toBe(false);

    const mockBadRollback = makeClient((sql) => {
      if (sql === 'ROLLBACK') throw new Error('ROLLBACK_FAIL');
    });
    await expect(
      inPromotionsTransaction(
        { connect: async () => mockBadRollback.client },
        async () => {
          throw new Error('WORK_FAIL');
        },
        true,
        { deadlineAt: performance.now() + 2000 },
      ),
    ).rejects.toThrow('WORK_FAIL');
    expect(mockBadRollback.releaseCount).toBe(1);
    expect(mockBadRollback.destroyFlag).toBe(true);
  });
});
