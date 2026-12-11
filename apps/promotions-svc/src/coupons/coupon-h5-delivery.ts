import { randomUUID } from 'node:crypto';
import {
  isServiceBusError,
  type ServiceBusReceivedMessage,
  type ServiceBusSender,
} from '@azure/service-bus';
import {
  inPromotionsTransaction,
  type SqlPool,
} from '../infrastructure/persistence/sql-transaction.js';
import { parseCouponCommand, type CouponCommand } from './coupon-command.js';
import { couponH5Queue, type CouponH5Worker } from './coupon-h5-operations.js';
import {
  couponH5EnvelopeLimit,
  encodeCouponH5Envelope,
} from './coupon-h5-envelope.js';
import { PromotionsOperationLogger } from '../infrastructure/logging/operation-logger.js';
import { record } from './schema-validator.js';
import {
  classifyPostgresError,
  emitOperationalEvent,
  recordServiceBusSettlement,
} from '../../../../ops/observability/runtime.mjs';

export interface CouponH5Claim {
  token: string;
  messageId: string;
  command: CouponCommand;
}

export class CouponH5DeliveryStore {
  constructor(private readonly pool: SqlPool) {}

  async assertAvailable(): Promise<void> {
    await inPromotionsTransaction(
      this.pool,
      async (client) => {
        const result = await client.query(`SELECT bool_and(
        has_table_privilege(current_user, name, 'SELECT')
        AND has_table_privilege(current_user, name, 'INSERT')
        AND has_table_privilege(current_user, name, 'UPDATE')
      ) AS available FROM (VALUES ('promotions.h5_coupon_operations'),
        ('promotions.h5_coupon_outbox')) AS tables(name)`);
        if (result.rows[0]?.available !== true)
          throw new Error('COUPON_H5_STORAGE_UNAVAILABLE');
      },
      true,
    );
  }

  claim(): Promise<CouponH5Claim | undefined> {
    return inPromotionsTransaction(this.pool, async (client) => {
      const selected =
        await client.query(`SELECT d.message_id,o.command FROM promotions.h5_coupon_outbox d
        JOIN promotions.h5_coupon_operations o ON o.operation_id=d.operation_id AND o.message_id=d.message_id
        WHERE o.status='ACCEPTED' AND d.next_attempt_at<'infinity'::timestamptz
          AND d.next_attempt_at<=clock_timestamp()
          AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
        ORDER BY d.next_attempt_at,d.created_at,d.message_id FOR UPDATE OF d SKIP LOCKED LIMIT 1`);
      const row = selected.rows[0];
      if (!row) return undefined;
      const command = parseCouponCommand(row.command, 'modulo-ventas');
      const token = randomUUID();
      await client.query(
        `UPDATE promotions.h5_coupon_outbox SET lease_token=$2,
        lease_until=clock_timestamp()+interval '30 seconds',attempts=attempts+1 WHERE message_id=$1`,
        [row.message_id, token],
      );
      return { token, messageId: String(row.message_id), command };
    });
  }

  finish(
    claim: CouponH5Claim,
    outcome: 'sent' | 'pending' | 'too-large',
  ): Promise<boolean> {
    return inPromotionsTransaction(this.pool, async (client) => {
      const result = await client.query(
        `UPDATE promotions.h5_coupon_outbox SET
        sent_at=CASE WHEN $3='sent' THEN clock_timestamp() ELSE NULL END,
        next_attempt_at=CASE WHEN $3='too-large' THEN 'infinity'::timestamptz
          WHEN $3='pending' THEN clock_timestamp()+make_interval(secs=>LEAST(60,power(2,LEAST(attempts,6))::int))
          ELSE clock_timestamp()+interval '60 seconds' END,
        last_error=CASE WHEN $3='sent' THEN NULL WHEN $3='too-large' THEN 'MESSAGE_TOO_LARGE' ELSE 'SEND_NOT_CONFIRMED' END,
        lease_token=NULL,lease_until=NULL
        WHERE message_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() RETURNING message_id`,
        [claim.messageId, claim.token, outcome],
      );
      return result.rows.length === 1;
    });
  }
}

export class CouponH5Relay {
  constructor(
    private readonly store: Pick<CouponH5DeliveryStore, 'claim' | 'finish'>,
    private readonly sender: Pick<
      ServiceBusSender,
      'createMessageBatch' | 'sendMessages'
    >,
    private readonly logger: Pick<
      PromotionsOperationLogger,
      'couponH5MessageTooLarge'
    > = new PromotionsOperationLogger(),
  ) {}

  async publishOne(): Promise<
    'empty' | 'sent' | 'pending' | 'too-large' | 'lease-lost'
  > {
    const claim = await this.store.claim();
    if (!claim) return 'empty';
    const body = encodeCouponH5Envelope(claim.command);
    const outcome =
      body.length > couponH5EnvelopeLimit
        ? 'too-large'
        : await this.send(claim, body);
    if (!(await this.store.finish(claim, outcome))) return 'lease-lost';
    if (outcome === 'too-large')
      this.logger.couponH5MessageTooLarge(
        claim.command.operation_id,
        claim.messageId,
      );
    return outcome;
  }

  private async send(
    claim: CouponH5Claim,
    body: Buffer,
  ): Promise<'sent' | 'pending' | 'too-large'> {
    try {
      const batch = await this.sender.createMessageBatch({
        abortSignal: AbortSignal.timeout(10_000),
      });
      if (
        !batch.tryAddMessage({
          body,
          messageId: claim.messageId,
          correlationId: claim.command.correlation_id,
          subject: claim.command.name,
          contentType: 'application/json',
          applicationProperties: {
            producer: 'promotions-svc',
            schema_version: 2,
            route_version: 1,
            admitted_client: 'modulo-ventas',
          },
        })
      )
        return 'too-large';
      await this.sender.sendMessages(batch, {
        abortSignal: AbortSignal.timeout(10_000),
      });
      return 'sent';
    } catch (error) {
      if (isServiceBusError(error) && error.code === 'MessageSizeExceeded')
        return 'too-large';
      return 'pending';
    }
  }
}

export interface CouponH5Settlement {
  completeMessage(message: ServiceBusReceivedMessage): Promise<void>;
  abandonMessage(message: ServiceBusReceivedMessage): Promise<void>;
  deadLetterMessage(
    message: ServiceBusReceivedMessage,
    options: { deadLetterReason: string; deadLetterErrorDescription: string },
  ): Promise<void>;
}

// Construct only for the internally owned queue after validating its Sender/
// Receiver ACLs. No G5 connection or claim in the wire body grants queue access.
export class CouponH5DeliveryHandler {
  constructor(
    queue: string,
    private readonly worker: Pick<CouponH5Worker, 'process'>,
    private readonly settlement: CouponH5Settlement,
  ) {
    if (queue !== couponH5Queue) throw new Error('INVALID_COUPON_H5_QUEUE');
  }

  async handle(message: ServiceBusReceivedMessage): Promise<void> {
    let command: CouponCommand;
    try {
      if (
        !(message.body instanceof Uint8Array) ||
        message.body.length > 256 * 1024 ||
        message.contentType !== 'application/json' ||
        message.applicationProperties?.producer !== 'promotions-svc' ||
        message.applicationProperties?.admitted_client !== 'modulo-ventas' ||
        message.applicationProperties?.schema_version !== 2 ||
        message.applicationProperties?.route_version !== 1
      )
        throw new Error();
      const value: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(message.body),
      );
      if (!record(value) || value.producer !== 'promotions-svc')
        throw new Error();
      // The durable admission retains the authenticated actor and the H4
      // command shape used by the processor. Only Promotions emits to H5.
      command = parseCouponCommand(
        { ...value, producer: 'modulo-ventas' },
        'modulo-ventas',
      );
      if (
        message.messageId !== command.message_id ||
        message.subject !== command.name ||
        message.correlationId !== command.correlation_id
      )
        throw new Error();
    } catch {
      await this.settlement.deadLetterMessage(message, {
        deadLetterReason: 'INVALID_COUPON_H5_COMMAND',
        deadLetterErrorDescription: 'Contract or route validation failed',
      });
      recordServiceBusSettlement({
        destination: couponH5Queue,
        messageId: String(message.messageId ?? ''),
        correlationId:
          typeof message.correlationId === 'string'
            ? message.correlationId
            : undefined,
        settlementType: 'dead_letter',
        outcome: 'settled',
        errorCategory: 'invalid_coupon_h5_command',
        deliveryCount:
          typeof message.deliveryCount === 'number'
            ? message.deliveryCount
            : undefined,
      });
      return;
    }
    try {
      await this.worker.process(command);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'INVALID_COUPON_H5_COMMAND'
      ) {
        await this.settlement.deadLetterMessage(message, {
          deadLetterReason: 'UNADMITTED_COUPON_H5_COMMAND',
          deadLetterErrorDescription: 'No matching durable admission',
        });
        recordServiceBusSettlement({
          destination: couponH5Queue,
          operationId: command.operation_id,
          messageId: String(message.messageId ?? ''),
          correlationId: command.correlation_id,
          settlementType: 'dead_letter',
          outcome: 'settled',
          errorCategory: 'unadmitted_coupon_h5_command',
          deliveryCount:
            typeof message.deliveryCount === 'number'
              ? message.deliveryCount
              : undefined,
        });
      } else {
        const pgInfo = classifyPostgresError(error);
        emitOperationalEvent({
          eventName: 'coupon.h5.worker_failed',
          operationId: command.operation_id,
          upstreamService: couponH5Queue,
          messageId: String(message.messageId ?? ''),
          correlationId: command.correlation_id,
          operationStage: 'worker_process',
          outcome: 'failed',
          errorCategory: pgInfo.errorCategory,
          sqlstate: pgInfo.sqlstate,
          deliveryCount:
            typeof message.deliveryCount === 'number'
              ? message.deliveryCount
              : undefined,
          level: 'error',
        });
        await this.settlement.abandonMessage(message);
        recordServiceBusSettlement({
          destination: couponH5Queue,
          operationId: command.operation_id,
          messageId: String(message.messageId ?? ''),
          correlationId: command.correlation_id,
          settlementType: 'abandon',
          outcome: 'settled',
          errorCategory: pgInfo.errorCategory,
          deliveryCount:
            typeof message.deliveryCount === 'number'
              ? message.deliveryCount
              : undefined,
        });
      }
      return;
    }
    // Do not abandon/deadletter a committed business operation if settlement fails.
    emitOperationalEvent({
      eventName: 'message_processing_completed',
      operationId: command.operation_id,
      upstreamService: couponH5Queue,
      messageId: String(message.messageId ?? ''),
      correlationId: command.correlation_id,
      operationStage: 'process',
      outcome: 'completed',
      deliveryCount:
        typeof message.deliveryCount === 'number'
          ? message.deliveryCount
          : undefined,
    });
    await this.settlement.completeMessage(message);
    recordServiceBusSettlement({
      destination: couponH5Queue,
      operationId: command.operation_id,
      messageId: String(message.messageId ?? ''),
      correlationId: command.correlation_id,
      settlementType: 'complete',
      outcome: 'settled',
      deliveryCount:
        typeof message.deliveryCount === 'number'
          ? message.deliveryCount
          : undefined,
    });
  }
}
