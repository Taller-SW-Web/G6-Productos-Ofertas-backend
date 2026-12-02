import { DefaultAzureCredential } from '@azure/identity';
import { ServiceBusClient } from '@azure/service-bus';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createG6ServiceBusClient } from './g6-local-service-bus-client.js';

const namespace = 'g6-local-emulator.servicebus.windows.net';
const connection =
  'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';
const credential = new DefaultAzureCredential();

afterEach(() => vi.unstubAllEnvs());

describe('Price Audit local Service Bus adapter', () => {
  it('creates a client only with the fixed emulator settings in development', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('G6_SERVICE_BUS_EMULATOR_ENABLED', 'true');
    vi.stubEnv('G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING', connection);
    vi.stubEnv('G6_SERVICE_BUS_PRODUCTION_ENABLED', 'false');
    vi.stubEnv('SERVICE_BUS_NAMESPACE_FQDN', namespace);

    const client = createG6ServiceBusClient(namespace, credential);
    expect(client).toBeInstanceOf(ServiceBusClient);
    await client.close();
  });

  it('rejects emulator mode in production and arbitrary destinations', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('G6_SERVICE_BUS_EMULATOR_ENABLED', 'true');
    vi.stubEnv('G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING', connection);
    expect(() => createG6ServiceBusClient(namespace, credential)).toThrow(
      'G6_LOCAL_EMULATOR_FORBIDDEN',
    );

    vi.stubEnv('NODE_ENV', 'development');
    expect(() =>
      createG6ServiceBusClient('other.servicebus.windows.net', credential),
    ).toThrow('G6_LOCAL_EMULATOR_FORBIDDEN');
    vi.stubEnv(
      'G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING',
      'Endpoint=sb://somewhere-else.servicebus.windows.net/;',
    );
    expect(() => createG6ServiceBusClient(namespace, credential)).toThrow(
      'G6_LOCAL_EMULATOR_FORBIDDEN',
    );
  });
});
