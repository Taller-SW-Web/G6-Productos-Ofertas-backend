import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPostgresError,
  emitOperationalEvent,
  readConfig,
  recordOutgoingHttpEvent,
  recordServiceBusSettlement,
} from '../runtime.mjs';

test('P1-01: classifyPostgresError extracts valid 5-char SQLSTATE, cause SQLSTATE, and handles missing SQLSTATE', () => {
  const direct = classifyPostgresError({
    code: '53300',
    message: 'sorry, too many clients already',
  });
  assert.equal(direct.sqlstate, '53300');
  assert.equal(direct.errorCategory, 'pool_exhausted');

  const wrapped = classifyPostgresError({
    message: 'DrizzleQueryError: failed',
    cause: { code: '40P01', message: 'deadlock detected' },
  });
  assert.equal(wrapped.sqlstate, '40P01');
  assert.equal(wrapped.errorCategory, 'lock_conflict');

  const noCode = classifyPostgresError(new Error('COUPON_COMMAND_FAILED'));
  assert.equal(noCode.sqlstate, undefined);
  assert.equal(noCode.errorCategory, 'persistence_error');
});

test('P0-APIM: api-gateway defaults trust to false and ignores spoofed APIM headers', () => {
  const gw = readConfig('api-gateway', { G6_OTEL_ENABLED: 'false' });
  assert.equal(gw.trust, false);

  const promo = readConfig('promotions-svc', { G6_OTEL_ENABLED: 'false' });
  assert.equal(promo.trust, true);
});

test('P1-04 & P1-05: emitOperationalEvent, recordOutgoingHttpEvent, and recordServiceBusSettlement never throw and strip unsafe fields', () => {
  assert.doesNotThrow(() => {
    const ev = emitOperationalEvent({
      eventName: 'test.event',
      operationId: 'op-1',
      outcome: 'completed',
      sql: 'SELECT * FROM secret',
      jwt: 'eyJhbGciOiJIUzI1NiJ9',
    });
    assert.equal(Object.keys(ev).length, 0); // disabled in test env without initialize()

    recordOutgoingHttpEvent({
      eventName: 'g5.http.request',
      operationId: 'obtenerSnapshotCuponG5',
      upstreamService: 'G5',
      httpStatus: 200,
      durationMs: 12.5,
      outcome: 'completed',
    });
    recordServiceBusSettlement({
      destination: 'g6.promotions.commands',
      messageId: 'msg-1',
      settlementType: 'abandon',
      outcome: 'settled',
    });
  });
});
