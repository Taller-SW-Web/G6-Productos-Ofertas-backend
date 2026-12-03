import {
  initialize,
  shutdownTelemetry,
  observeReceiver,
  destinations,
} from '../runtime.mjs';
await initialize('pricing-svc');
const { ServiceBusClient } = await import('@azure/service-bus');
const { trace } = await import('@opentelemetry/api');
const { randomUUID } = await import('node:crypto');
const assert = (await import('node:assert/strict')).default;
const endpoint = new URL(process.env.H6_SB_ENDPOINT);
assert.equal(endpoint.hostname, '127.0.0.1');
const connection = `Endpoint=sb://${endpoint.host};SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`;
const client = new ServiceBusClient(connection, {
  retryOptions: { maxRetries: 3, timeoutInMs: 10000 },
});
const errors = [];
let processed = 0,
  retries = 0,
  deadletters = 0;
let duplicateDeliveries = 0;
try {
  for (const destination of destinations) {
    const sender = client.createSender(destination);
    const receiver = observeReceiver(client.createReceiver(destination));
    const ids = {
      message_id: randomUUID(),
      correlation_id: randomUUID(),
      operation_id: randomUUID(),
      causation_id: randomUUID(),
    };
    let resolveProcessed;
    let deliveries = 0;
    const done = new Promise((resolve) => {
      resolveProcessed = resolve;
    });
    const subscription = receiver.subscribe(
      {
        async processMessage(message) {
          assert.equal(message.messageId, ids.message_id);
          assert.equal(message.correlationId, ids.correlation_id);
          assert.equal(message.body.operation_id, ids.operation_id);
          assert.equal(message.body.causation_id, ids.causation_id);
          assert.match(
            message.applicationProperties['Diagnostic-Id'],
            /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
          );
          if (
            destination === 'g6.price-audit.from.pricing' &&
            message.deliveryCount === 0
          ) {
            retries++;
            await receiver.abandonMessage(message);
            return;
          }
          if (destination === 'g6.price-audit.from.pricing') {
            await receiver.deadLetterMessage(message, {
              deadLetterReason: 'H6_ISOLATED_TEST',
            });
            deadletters++;
          } else await receiver.completeMessage(message);
          deliveries++;
          if (deliveries === 1) processed++;
          else duplicateDeliveries++;
          if (destination !== 'g6.catalog.from.taxonomy' || deliveries === 2)
            resolveProcessed();
        },
        async processError() {
          errors.push('TRANSPORT_ERROR');
        },
      },
      { autoCompleteMessages: false, maxConcurrentCalls: 1 },
    );
    await trace
      .getTracer('h6.test')
      .startActiveSpan('isolated-send', async (span) => {
        try {
          await sender.sendMessages({
            body: ids,
            messageId: ids.message_id,
            correlationId: ids.correlation_id,
            applicationProperties: { producer: 'h6-isolated' },
          });
          if (destination === 'g6.catalog.from.taxonomy')
            await sender.sendMessages({
              body: ids,
              messageId: ids.message_id,
              correlationId: ids.correlation_id,
              applicationProperties: { producer: 'h6-isolated' },
            });
        } finally {
          span.end();
        }
      });
    let timer;
    try {
      await Promise.race([
        done,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('H6_PROCESS_TIMEOUT')),
            20000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      await subscription.close();
      await receiver.close();
      await sender.close();
    }
    if (destination === 'g6.price-audit.from.pricing') {
      const dlqClient = new ServiceBusClient(connection, {
        retryOptions: { maxRetries: 3, timeoutInMs: 10000 },
      });
      const dlq = dlqClient.createReceiver(destination, {
        subQueueType: 'deadLetter',
      });
      // Keep the DLQ receive link open while settling. The emulator's detached
      // receiveMessages/management settlement path does not reliably confirm DLQ ACK.
      let dlqResolve, dlqReject;
      const dlqDone = new Promise((resolve, reject) => {
        dlqResolve = resolve;
        dlqReject = reject;
      });
      const dlqSub = dlq.subscribe(
        {
          async processMessage(message) {
            try {
              assert.equal(message.messageId, ids.message_id);
              await dlq.completeMessage(message);
              dlqResolve();
            } catch (error) {
              dlqReject(error);
            }
          },
          async processError(args) {
            // The emulator can detach a receive link while the SDK reconnects it.
            // Retryable transport errors are not a terminal message disposition.
            if (!args.error.retryable)
              dlqReject(new Error('H6_DLQ_TRANSPORT_ERROR'));
          },
        },
        { autoCompleteMessages: false },
      );
      let dlqTimer;
      try {
        await Promise.race([
          dlqDone,
          new Promise((_, reject) => {
            dlqTimer = setTimeout(
              () => reject(new Error('H6_DLQ_TIMEOUT')),
              10000,
            );
          }),
        ]);
      } finally {
        clearTimeout(dlqTimer);
        await dlqSub.close();
      }
      await dlq.close();
      const verify = dlqClient.createReceiver(destination, {
        subQueueType: 'deadLetter',
      });
      assert.equal((await verify.peekMessages(1)).length, 0);
      await verify.close();
      await dlqClient.close();
    }
  }
  // A closed sender fails without sending a second copy or modifying a business outcome.
  const sender = client.createSender('g6.price-audit.from.pricing');
  await sender.close();
  await assert.rejects(
    sender.sendMessages({ body: { operation_id: randomUUID() } }),
  );
  const unavailable = new ServiceBusClient(
    'Endpoint=sb://127.0.0.1:1;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;',
    { retryOptions: { maxRetries: 0, timeoutInMs: 1000 } },
  );
  try {
    await assert.rejects(
      unavailable
        .createSender('g6.price-audit.from.pricing')
        .sendMessages(
          { body: { operation_id: randomUUID() } },
          { abortSignal: AbortSignal.timeout(500) },
        ),
    );
  } finally {
    await unavailable.close();
  }
  assert.equal(processed, 19);
  assert.equal(retries, 1);
  assert.equal(deadletters, 1);
  assert.equal(errors.length, 0);
  assert.equal(duplicateDeliveries, 1);
  process.send?.({
    processed,
    retries,
    deadletters,
    duplicateDeliveries,
    transportFailures: 1,
  });
} finally {
  await client.close();
  await shutdownTelemetry();
  process.disconnect?.();
}
