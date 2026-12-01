/**
 * Adaptador opt-in para G6 H5. Copiar por servicio para respetar rootDir de tsconfig.
 * Produccion: mantiene Managed Identity + @azure/service-bus sin cambiar contratos.
 * DEV: permite SOLO el emulador oficial en loopback y exige namespace centinela.
 */
import type { DefaultAzureCredential } from '@azure/identity';
import {
  ServiceBusClient,
  type ServiceBusClientOptions,
} from '@azure/service-bus';

const LOCAL_NAMESPACE = 'g6-local-emulator.servicebus.windows.net';
const LOCAL_CONNECTION =
  'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';

export function createG6ServiceBusClient(
  namespace: string,
  credential: Pick<DefaultAzureCredential, 'getToken'>,
  options?: ServiceBusClientOptions,
): ServiceBusClient {
  const mode = process.env.G6_SERVICE_BUS_EMULATOR_ENABLED;
  const raw = process.env.G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING;
  if (mode === undefined || mode === 'false') {
    if (namespace === LOCAL_NAMESPACE || raw !== undefined) {
      throw new Error('G6_LOCAL_EMULATOR_INCONSISTENT_CONFIGURATION');
    }
    // El camino normal de Azure sigue usando identidad administrada.
    return new ServiceBusClient(namespace, credential, options);
  }
  if (
    mode !== 'true' ||
    process.env.NODE_ENV !== 'development' ||
    process.env.G6_SERVICE_BUS_PRODUCTION_ENABLED === 'true' ||
    namespace !== LOCAL_NAMESPACE ||
    raw !== LOCAL_CONNECTION ||
    process.env.G6_ISOLATED_SERVICE_BUS_URL !== undefined
  ) {
    throw new Error('G6_LOCAL_EMULATOR_FORBIDDEN');
  }
  return new ServiceBusClient(LOCAL_CONNECTION, options);
}
