import net from 'node:net';

// Test-process egress guard, installed before loading the real Azure exporter.
// No production SDK/HTTP implementation is replaced: only non-loopback TCP is denied.
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host =
    typeof first === 'object'
      ? (first.host ?? 'localhost')
      : typeof args[1] === 'string'
        ? args[1]
        : 'localhost';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    const count = Symbol.for('g6.test.blockedConnections');
    globalThis[count] = (globalThis[count] ?? 0) + 1;
    // Match real socket failures: report asynchronously after HTTP/TLS attaches
    // its error listeners. Never open a socket to the rejected destination.
    setImmediate(() => this.destroy(new Error('H6_NONLOCAL_NETWORK_BLOCKED')));
    return this;
  }
  return Reflect.apply(original, this, args);
};
