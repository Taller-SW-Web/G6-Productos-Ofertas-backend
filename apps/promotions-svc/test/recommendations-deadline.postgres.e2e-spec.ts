import { Client, Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import {
  configureStatementBudget,
  inPromotionsTransaction,
} from '../src/infrastructure/persistence/sql-transaction.js';
import { PromotionsDependencyTimeout } from '../src/infrastructure/resilience/deadline.js';

const enabled = process.env.PROMOTIONS_REC_POSTGRES_TESTS === '1';
const connectionString = process.env.PROMOTIONS_REC_TEST_DATABASE_URL ?? '';
const isLocal = connectionString.startsWith(
  'postgresql://postgres:synthetic-rec-local-only@127.0.0.1:',
);

(enabled && isLocal ? describe : describe.skip)(
  'Recommendations real PostgreSQL deadline & pool E2E (max=1)',
  () => {
    let pool: Pool;

    beforeEach(async () => {
      pool = new Pool({ connectionString, max: 1 });
      await pool.query('SELECT 1');
    });

    afterEach(async () => {
      await pool.end();
    });

    it('A. late acquisition after timeout releases automatically and recovers pool', async () => {
      const holder = await pool.connect();
      expect(pool.totalCount).toBe(1);
      expect(pool.idleCount).toBe(0);

      await expect(
        inPromotionsTransaction(pool, async () => 'never', true, {
          deadlineAt: performance.now() + 50,
        }),
      ).rejects.toBeInstanceOf(PromotionsDependencyTimeout);

      holder.release();
      await delay(30);
      expect(pool.waitingCount).toBe(0);
      expect(pool.idleCount).toBe(1);

      const check = await pool.query('SELECT 1 AS ok');
      expect(check.rows[0]?.ok).toBe(1);
    });

    it('B. slow pg_sleep query hits statement_timeout (57014), rolls back, and recovers pool', async () => {
      let capturedCode: string | undefined;
      try {
        await inPromotionsTransaction(
          pool,
          async (client) => {
            await client.query('SELECT pg_sleep(0.5)');
          },
          true,
          { deadlineAt: performance.now() + 100 },
        );
        throw new Error('Expected timeout');
      } catch (err) {
        capturedCode = (err as { code?: string }).code;
      }
      expect(capturedCode).toBe('57014');
      expect(pool.waitingCount).toBe(0);
      expect(pool.idleCount).toBe(1);

      const check = await pool.query('SELECT 1 AS ok');
      expect(check.rows[0]?.ok).toBe(1);
    });

    it('C. accumulated budget across two statements enforces remaining time on second query (600ms total, 350ms + 350ms)', async () => {
      const deadlineAt = performance.now() + 600;
      let firstSucceeded = false;
      let secondStarted = false;
      let secondTimeoutMs: number | undefined;
      let secondErr: unknown;
      try {
        await inPromotionsTransaction(
          pool,
          async (client) => {
            await configureStatementBudget(client, { deadlineAt });
            await client.query('SELECT pg_sleep(0.35)');
            firstSucceeded = true;
            await configureStatementBudget(client, { deadlineAt });
            const res = await client.query('SHOW statement_timeout');
            const raw = String(res.rows[0]?.statement_timeout ?? '');
            secondTimeoutMs = raw.endsWith('ms')
              ? Number.parseFloat(raw)
              : raw.endsWith('s')
                ? Number.parseFloat(raw) * 1000
                : Number.NaN;
            secondStarted = true;
            await client.query('SELECT pg_sleep(0.35)');
          },
          true,
          { deadlineAt },
        );
      } catch (err) {
        secondErr = err;
      }
      expect(firstSucceeded).toBe(true);
      expect(secondStarted).toBe(true);
      expect(secondTimeoutMs).toBeDefined();
      expect(secondTimeoutMs!).toBeLessThan(600);
      expect(secondErr).toBeDefined();
      const code = (secondErr as { code?: string }).code;
      expect(code).toBe('57014');
      expect(pool.waitingCount).toBe(0);
      const check = await pool.query('SELECT 1 AS ok');
      expect(check.rows[0]?.ok).toBe(1);
    });

    it('C-control. without recalculating budget, two 350ms queries succeed under a 600ms per-statement timeout', async () => {
      await inPromotionsTransaction(
        pool,
        async (client) => {
          await client.query(
            "SELECT set_config('statement_timeout', '600ms', true)",
          );
          await client.query('SELECT pg_sleep(0.35)');
          await client.query('SELECT pg_sleep(0.35)');
        },
        true,
      );
      expect(pool.waitingCount).toBe(0);
    });

    it('D. table lock on disposable table hits lock_timeout (55P03) and recovers pool', async () => {
      await pool.query(
        'CREATE TABLE IF NOT EXISTS _rec_lock_test (id int primary key)',
      );
      const locker = new Client({ connectionString });
      await locker.connect();
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE _rec_lock_test IN ACCESS EXCLUSIVE MODE');

      let lockCode: string | undefined;
      try {
        await inPromotionsTransaction(
          pool,
          async (client) => {
            await client.query('SELECT * FROM _rec_lock_test');
          },
          true,
          { deadlineAt: performance.now() + 120 },
        );
      } catch (err) {
        lockCode = (err as { code?: string }).code;
      } finally {
        await locker.query('ROLLBACK');
        await locker.end();
      }
      expect(['55P03', '57014']).toContain(lockCode);
      expect(pool.waitingCount).toBe(0);
      const check = await pool.query('SELECT 1 AS ok');
      expect(check.rows[0]?.ok).toBe(1);
    });

    it('E. cancellation during operation prevents subsequent queries and recovers pool', async () => {
      const ac = new AbortController();
      let secondRan = false;
      const p = inPromotionsTransaction(
        pool,
        async (client) => {
          await client.query('SELECT pg_sleep(0.15)');
          await configureStatementBudget(client, {
            signal: ac.signal,
            deadlineAt: performance.now() + 1000,
          });
          secondRan = true;
        },
        true,
        { signal: ac.signal, deadlineAt: performance.now() + 1000 },
      );
      await delay(40);
      ac.abort(new Error('CLIENT_CANCELLED'));
      await expect(p).rejects.toThrow('CLIENT_CANCELLED');
      expect(secondRan).toBe(false);
      expect(pool.waitingCount).toBe(0);
      const check = await pool.query('SELECT 1 AS ok');
      expect(check.rows[0]?.ok).toBe(1);
    });
  },
);
