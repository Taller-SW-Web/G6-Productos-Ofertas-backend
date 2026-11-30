import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONTRACT_ROUTES } from '../src/routing/contract-routes.js';
import { G5_H5_ROUTES } from '../src/routing/g5-h5-routes.js';

interface ContractSnapshot {
  docsSha: string;
  contractState: string;
  openApiVersion: string;
  approvalStatus: string;
  operationCount: number;
  operations: {
    method: string;
    path: string;
    operationId: string;
    service: string | null;
    security: string[];
    scope: string | null;
    audience: string | null;
    clients: string[] | null;
    role: string | null;
    introspection: boolean;
    headers: {
      name: string;
      required: boolean;
      minLength: number | null;
      maxLength: number | null;
    }[];
    requestTypes: string[];
    responses: Record<
      string,
      { types: string[]; codes: string[]; headers: string[] }
    >;
    internal: boolean;
    runtimeStatus: string | null;
    errorCodesDeclared: boolean;
    unclassifiedErrorStatuses: string[];
  }[];
}

const snapshot = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('./fixtures/openapi-0.7.0-rc.3.parity.json', import.meta.url),
    ),
    'utf8',
  ),
) as ContractSnapshot;

const internalOperationIds = [
  'obtenerContextoSku',
  'obtenerContextosSkuLote',
  'filtrarSkusVendiblesInterno',
  'obtenerEvidenciaReservaCuponInterno',
  'obtenerContenidoCargaMasivaInternoH5',
];
const exportLookup = snapshot.operations.find(
  (operation) => operation.operationId === 'obtenerExportacionGeneralProductos',
)!;
const exportCorrelationCandidate = {
  ...exportLookup,
  operationId: 'conciliarExportacionGeneralPorCorrelacion',
  path: '/api/v1/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}',
  responses: {
    '200': {
      types: ['application/json'],
      codes: [],
      headers: ['cache-control'],
    },
    '400': {
      types: ['application/problem+json'],
      codes: ['VALIDACION'],
      headers: [],
    },
    '401': exportLookup.responses['401']!,
    '403': exportLookup.responses['403']!,
    '404': exportLookup.responses['404']!,
    '503': exportLookup.responses['503']!,
  },
};
const exportCreationConflict = {
  types: ['application/problem+json'],
  codes: ['IDEMPOTENCY_CONFLICT'],
  headers: [],
};
const pricingAdminOperationIds = [
  'obtenerDefinicionPrecioProductoAdministracion',
  'obtenerDefinicionPrecioSkuAdministracion',
];
const pricingAdminErrors = {
  '500': {
    types: ['application/problem+json'],
    codes: ['ERROR_INTERNO'],
    headers: [],
  },
  '503': {
    types: ['application/problem+json'],
    codes: ['SERVICIO_NO_DISPONIBLE'],
    headers: [],
  },
};
const missingPublicOperationIds: string[] = [];
const missingErrorCodeMetadataOperationIds = [
  'filtrarSkusVendiblesInterno',
  'obtenerEvidenciaReservaCuponInterno',
];
const unclassifiedInternalErrorStatuses = [
  {
    operationId: 'filtrarSkusVendiblesInterno',
    statuses: ['400', '401', '403', '429', '500', '503'],
  },
  {
    operationId: 'obtenerContenidoCargaMasivaInternoH5',
    statuses: ['400'],
  },
  {
    operationId: 'obtenerEvidenciaReservaCuponInterno',
    statuses: ['400', '401', '403', '404', '429', '500', '503'],
  },
];
const h5OperationIds = [
  'admitirConsumoCuponH5',
  'admitirRestauracionCuponH5',
  'obtenerOperacionCuponH5',
  'obtenerEstadoReservaH5',
];
function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

function routeMetadata(route: (typeof CONTRACT_ROUTES)[number]) {
  return {
    method: route.method,
    path: route.path,
    operationId: route.operationId,
    service: route.service,
    security: sorted(route.security),
    scope: route.scope ?? null,
    audience: route.audience ?? null,
    clients: route.clients ? sorted(route.clients) : null,
    role: route.role ?? null,
    introspection: route.introspection,
    headers: route.headers
      .map((header) => ({
        name: header.name.toLowerCase(),
        required: header.required,
        minLength: header.minLength ?? null,
        maxLength: header.maxLength ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    requestTypes: sorted(route.requestTypes),
    responses: Object.fromEntries(
      Object.entries(route.responses).map(([status, response]) => [
        status,
        {
          types: sorted(response.types),
          codes: sorted(response.codes),
          headers: sorted(
            response.headers.map((header) => header.toLowerCase()),
          ),
        },
      ]),
    ),
  };
}

describe('Gateway parity with the pinned H5 OpenAPI snapshot', () => {
  it('uses the latest internally approved Docs snapshot and its full inventory', () => {
    expect(snapshot).toMatchObject({
      docsSha: '06c2065a239b6c5b6d83209bb9a4d96a050389e0',
      contractState: 'MASTER_MERGED',
      openApiVersion: '0.7.0-rc.3',
      approvalStatus: 'APPROVED_G6',
    });
    expect(snapshot.operations).toHaveLength(snapshot.operationCount);
    const expectedBaseCount =
      snapshot.operations.filter(
        (operation) =>
          !operation.internal &&
          !h5OperationIds.includes(operation.operationId),
      ).length + 1;
    expect(CONTRACT_ROUTES).toHaveLength(expectedBaseCount);
    expect(G5_H5_ROUTES).toHaveLength(h5OperationIds.length);
    expect(
      new Set(snapshot.operations.map((operation) => operation.operationId))
        .size,
    ).toBe(snapshot.operationCount);
  });

  it('matches all registered route metadata and classifies every other operation', () => {
    const contractById = new Map(
      snapshot.operations.map((operation) => [
        operation.operationId,
        operation,
      ]),
    );
    // Candidate G6 extension documented in CONTRATO_EXPORTACION_INTERNA_G6.md.
    expect(contractById.has(exportCorrelationCandidate.operationId)).toBe(
      false,
    );
    contractById.set(
      exportCorrelationCandidate.operationId,
      exportCorrelationCandidate,
    );
    const creation = contractById.get('crearExportacionGeneralProductos')!;
    contractById.set(creation.operationId, {
      ...creation,
      responses: { ...creation.responses, '409': exportCreationConflict },
    });
    for (const id of pricingAdminOperationIds) {
      const contract = contractById.get(id)!;
      // These reads have an established runtime role and correlation metadata.
      contractById.set(id, {
        ...contract,
        role: 'GESTOR_COMERCIAL',
        responses: Object.fromEntries(
          Object.entries({ ...contract.responses, ...pricingAdminErrors }).map(
            ([status, response]) => [
              status,
              { ...response, headers: ['x-correlation-id'] },
            ],
          ),
        ),
      });
    }
    const baseIds = CONTRACT_ROUTES.map((route) => route.operationId);
    const h5Ids = G5_H5_ROUTES.map((route) => route.operationId);
    const registeredIds = [...baseIds, ...h5Ids];

    expect(new Set(baseIds).size).toBe(baseIds.length);
    expect(new Set(h5Ids).size).toBe(h5Ids.length);
    expect(baseIds.filter((id) => h5Ids.includes(id))).toEqual([]);
    expect(new Set(registeredIds).size).toBe(registeredIds.length);

    const metadataMismatches: { operationId: string; fields: string[] }[] = [];
    for (const route of [...CONTRACT_ROUTES, ...G5_H5_ROUTES]) {
      const operation = contractById.get(route.operationId);
      expect(
        operation,
        `Missing Docs operation ${route.operationId}`,
      ).toBeDefined();
      const expectedMetadata = {
        method: operation!.method,
        path: operation!.path,
        operationId: operation!.operationId,
        service: operation!.service,
        security: sorted(operation!.security),
        scope: operation!.scope,
        audience: operation!.audience,
        clients: operation!.clients ? sorted(operation!.clients) : null,
        role: operation!.role,
        introspection: operation!.introspection,
        headers: operation!.headers
          .map((header) => ({
            name: header.name.toLowerCase(),
            required: header.required,
            minLength: header.minLength,
            maxLength: header.maxLength,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        requestTypes: sorted(operation!.requestTypes),
        responses: Object.fromEntries(
          Object.entries(operation!.responses).map(([status, response]) => [
            status,
            {
              types: sorted(response.types),
              codes: sorted(response.codes),
              headers: sorted(response.headers),
            },
          ]),
        ),
      };
      const actualMetadata = routeMetadata(route);
      const fields = Object.keys(expectedMetadata).filter(
        (field) =>
          JSON.stringify(
            actualMetadata[field as keyof typeof actualMetadata],
          ) !==
          JSON.stringify(
            expectedMetadata[field as keyof typeof expectedMetadata],
          ),
      );
      if (fields.length)
        metadataMismatches.push({ operationId: route.operationId, fields });
    }
    expect(metadataMismatches).toEqual([]);

    expect(sorted(h5Ids)).toEqual(sorted(h5OperationIds));
    expect(
      sorted(internalOperationIds.filter((id) => registeredIds.includes(id))),
    ).toEqual([]);
    expect(
      sorted(
        snapshot.operations
          .filter((operation) => operation.internal)
          .map((operation) => operation.operationId),
      ),
    ).toEqual(sorted(internalOperationIds));
    expect(
      sorted(
        snapshot.operations
          .filter((operation) => !operation.errorCodesDeclared)
          .map((operation) => operation.operationId),
      ),
    ).toEqual(sorted(missingErrorCodeMetadataOperationIds));
    expect(
      snapshot.operations
        .filter((operation) => operation.unclassifiedErrorStatuses.length > 0)
        .map((operation) => ({
          operationId: operation.operationId,
          statuses: operation.unclassifiedErrorStatuses,
        }))
        .sort((a, b) => a.operationId.localeCompare(b.operationId)),
    ).toEqual(
      [...unclassifiedInternalErrorStatuses].sort((a, b) =>
        a.operationId.localeCompare(b.operationId),
      ),
    );
    for (const route of [...CONTRACT_ROUTES, ...G5_H5_ROUTES]) {
      const operation = contractById.get(route.operationId);
      if (operation && !operation.errorCodesDeclared)
        expect(
          Object.values(route.responses).every(
            (response) => response.codes.length === 0,
          ),
        ).toBe(true);
    }

    const missingIds = snapshot.operations
      .map((operation) => operation.operationId)
      .filter(
        (id) =>
          !registeredIds.includes(id) && !internalOperationIds.includes(id),
      );
    expect(sorted(missingIds)).toEqual(sorted(missingPublicOperationIds));
    expect(missingIds).toHaveLength(0);
  });

  it('does not register duplicate method and parameter-pattern pairs', () => {
    const keys = [...CONTRACT_ROUTES, ...G5_H5_ROUTES].map(
      (route) => `${route.method} ${route.path.replace(/\{[^}]+\}/g, '{}')}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
  });
});
