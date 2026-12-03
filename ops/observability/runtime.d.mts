export function initialize(service: string): Promise<void>;
export function shutdownTelemetry(): Promise<void>;
export function setHttpRoute(route: string): void;
export function enrichLog(value: unknown, level?: string): unknown;
export function logFields(
  level?: string,
  record?: Record<string, unknown>,
): Record<string, string>;
export function recordSignal(signal: string): void;
export function observeReceiver<T>(receiver: T): T;
export const telemetryLifecycle: {
  provide: string;
  useValue: { onApplicationShutdown(): Promise<void> };
};
export function setCorrelationId(correlationId: string): void;
