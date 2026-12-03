import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import {
  PRICING_CONFIG,
  pricingPoolDefaults,
  type PricingConfig,
} from '../config/environment.js';
import { pricingSchema } from './pricing.schema.js';

export type PricingDb = NodePgDatabase<typeof pricingSchema>;
export type PricingTransaction = Parameters<
  Parameters<PricingDb['transaction']>[0]
>[0];

@Injectable()
export class PricingDatabase implements OnApplicationShutdown {
  readonly db: PricingDb;
  readonly idleTransactionTimeoutMillis: number;
  private readonly pool: Pool;
  private readonly connectionLimit: number;
  private readonly logger = new Logger(PricingDatabase.name);

  constructor(@Inject(PRICING_CONFIG) config: PricingConfig) {
    const settings = config.pool ?? pricingPoolDefaults;
    this.connectionLimit = settings.max;
    this.idleTransactionTimeoutMillis = settings.idleTransactionTimeoutMillis;
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      ssl: config.databaseSsl,
      max: settings.max,
      connectionTimeoutMillis: settings.connectionTimeoutMillis,
      idleTimeoutMillis: 10_000,
      query_timeout: settings.statementTimeoutMillis,
      statement_timeout: settings.statementTimeoutMillis,
      // Headroom for the legacy relay's 2 s bounded confirmation inside a tx.
      idle_in_transaction_session_timeout:
        settings.idleTransactionTimeoutMillis,
      options: '-c search_path=pg_catalog,pricing',
    });
    // pg-pool monitors idle clients. Checked-out clients can also lose
    // their connection while waiting between queries inside a transaction.
    this.pool.on('connect', (client) => {
      client.on('error', (error: Error & { code?: string }) => {
        if (error.code === '25P03')
          this.logger.warn(
            'PostgreSQL cerró una transacción inactiva de Pricing.',
          );
      });
    });
    this.pool.on('error', () =>
      this.logger.warn({
        event: 'pricing_pg_pool_error',
        ...this.poolState(),
      }),
    );
    this.db = drizzle(this.pool, { schema: pricingSchema, logger: false });
  }

  poolState() {
    return {
      limit: this.connectionLimit,
      total: this.pool.totalCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
    };
  }

  async check(): Promise<boolean> {
    try {
      await this.pool.query(
        'SELECT 1 FROM pricing.prices, pricing.price_validities, pricing.scheduled_prices, pricing.bulk_price_jobs, pricing.bulk_price_rows, pricing.outbox LIMIT 0',
      );
      const compatibility = await this.pool.query<{ compatible: boolean }>(`
          SELECT to_regclass('pricing.prices') IS NOT NULL
            AND to_regclass('pricing.price_validities') IS NOT NULL
            AND to_regclass('pricing.scheduled_prices') IS NOT NULL
            AND to_regclass('pricing.bulk_price_jobs') IS NOT NULL
            AND to_regclass('pricing.bulk_price_rows') IS NOT NULL
            AND to_regclass('pricing.outbox') IS NOT NULL
            AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='pricing' AND table_name='scheduled_prices' AND column_name='product_id')
            AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='pricing' AND table_name='scheduled_prices' AND column_name='correlation_id') AS compatible
      `);
      return compatibility.rows[0]?.compatible === true;
    } catch {
      this.logger.warn({
        event: 'pricing_database_readiness_failed',
        ...this.poolState(),
      });
      return false;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
