import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { PricingDatabase } from '../src/persistence/pricing.database.js';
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
        await expect(db.execute(sql`SELECT 1`)).rejects.toThrow();
        expect((await outcomes).map((outcome) => outcome.status)).toEqual([
          'rejected',
          'rejected',
        ]);
        const locks = await postgres.admin!.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(43210) AND pg_try_advisory_xact_lock(43211) AS acquired',
        );
        expect(locks.rows[0]?.acquired).toBe(true);
        await expect(database.check()).resolves.toBe(true);
      } finally {
        await database?.onApplicationShutdown();
        await postgres.stop();
      }
    }, 105_000);
  },
);
