import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { performance } from 'node:perf_hooks';
import { PricingDatabase } from '../src/persistence/pricing.database.js';
import { PricingRepository } from '../src/persistence/pricing.repository.js';
import { PricingPersistenceError } from '../src/persistence/persistence.error.js';
import { validateEnvironment } from '../src/config/environment.js';
import { IsolatedPostgres } from './isolated-postgres.js';

describe.skipIf(process.env.PRICING_TEST_POSTGRES !== '1')(
  'Pricing pool lifecycle on disposable PostgreSQL',
  () => {
    it('recovers a saturated pool after PostgreSQL rolls back an idle transaction', async () => {
      const postgres = new IsolatedPostgres();
      let database: PricingDatabase | undefined;
      try {
        await postgres.start();
        database = new PricingDatabase(
          validateEnvironment({
            NODE_ENV: 'test',
            PORT: '3002',
            DATABASE_URL: postgres.runtimeUrl,
          }),
        );
        const db = database.db;
        const holders: Promise<unknown>[] = [];
        const entered = [
          Promise.withResolvers<void>(),
          Promise.withResolvers<void>(),
        ];
        for (const [index, notification] of entered.entries()) {
          holders.push(
            db.transaction(async (tx) => {
              await tx.execute(
                sql`SELECT pg_advisory_xact_lock(${43210 + index})`,
              );
              notification.resolve();
              await delay(10_500);
              await tx.execute(sql`SELECT 1`);
            }),
          );
        }
        const outcomes = Promise.allSettled(holders);
        await Promise.all(entered.map((item) => item.promise));
        const started = performance.now();
        const blocked = Promise.resolve(db.execute(sql`SELECT 1`));
        const outcome = expect(blocked).rejects.toThrow();
        await vi.waitFor(() =>
          expect(database!.poolState()).toEqual({
            limit: 2,
            total: 2,
            idle: 0,
            waiting: 1,
          }),
        );
        await outcome;
        const saturatedMs = Math.round(performance.now() - started);
        expect(saturatedMs).toBeGreaterThanOrEqual(1700);
        expect(saturatedMs).toBeLessThan(5000);
        expect((await outcomes).map((outcome) => outcome.status)).toEqual([
          'rejected',
          'rejected',
        ]);
        const locks = await postgres.admin!.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(43210) AND pg_try_advisory_xact_lock(43211) AS acquired',
        );
        expect(locks.rows[0]?.acquired).toBe(true);
        await expect(database.check()).resolves.toBe(true);
        const recovered = performance.now();
        const reads = await Promise.all(
          Array.from({ length: 12 }, () =>
            db.execute(sql`SELECT pg_sleep(0.015)`),
          ),
        );
        const recoveredBatchMs = Math.round(performance.now() - recovered);
        expect(reads).toHaveLength(12);
        expect(recoveredBatchMs).toBeLessThan(2000);
        expect(database.poolState()).toMatchObject({
          limit: 2,
          total: 2,
          waiting: 0,
        });
        console.log('Pricing disposable PostgreSQL', {
          saturatedMs,
          recoveredBatchMs,
          ...database.poolState(),
        });
      } finally {
        await database?.onApplicationShutdown();
        await postgres.stop();
      }
    }, 105_000);

    it('applies local idle_in_transaction_session_timeout and recovers after backend termination', async () => {
      const postgres = new IsolatedPostgres();
      let database: PricingDatabase | undefined;
      try {
        await postgres.start();
        database = new PricingDatabase(
          validateEnvironment({
            NODE_ENV: 'test',
            PORT: '3002',
            DATABASE_URL: postgres.runtimeUrl,
          }),
        );
        const repository = new PricingRepository(database);
        await expect(
          repository.transaction(async (tx) => {
            const setting = await tx.execute<{ current_setting: string }>(
              sql`SELECT current_setting('idle_in_transaction_session_timeout')`,
            );
            expect(setting.rows[0]?.current_setting).toBe('10s');
            const pidRow = await tx.execute<{ pid: number }>(
              sql`SELECT pg_backend_pid() AS pid`,
            );
            const pid = pidRow.rows[0]!.pid;
            await postgres.admin!.query('SELECT pg_terminate_backend($1)', [
              pid,
            ]);
            await tx.execute(sql`SELECT 1`);
          }),
        ).rejects.toBeInstanceOf(PricingPersistenceError);

        await expect(database.check()).resolves.toBe(true);
        const state = database.poolState();
        expect(state.waiting).toBe(0);
        expect(state.total).toBeLessThanOrEqual(state.limit);
      } finally {
        await database?.onApplicationShutdown();
        await postgres.stop();
      }
    });
  },
);
