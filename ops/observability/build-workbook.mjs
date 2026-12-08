import { readFileSync, writeFileSync } from 'node:fs';
import { services } from './runtime.mjs';
const options = (values) =>
  values.map((value) => ({ value, label: value === '*' ? 'Todos' : value }));
const parameters = [
  {
    name: 'TimeRange',
    type: 4,
    value: { durationMs: 3600000 },
    typeSettings: {
      selectableValues: [
        { durationMs: 3600000 },
        { durationMs: 21600000 },
        { durationMs: 86400000 },
      ],
    },
  },
  {
    name: 'Service',
    type: 2,
    value: '*',
    jsonData: JSON.stringify(options(['*', ...services])),
  },
  {
    name: 'Result',
    type: 2,
    value: '*',
    jsonData: JSON.stringify(options(['*', '5xx', 'failed', 'other'])),
  },
  { name: 'TraceId', type: 1, value: '' },
  { name: 'CorrelationId', type: 1, value: '' },
  { name: 'ClientId', type: 1, value: '' },
  { name: 'Operation', type: 1, value: '' },
  { name: 'Revision', type: 1, value: '' },
  { name: 'HttpStatus', type: 1, value: '' },
  { name: 'FailureCategory', type: 1, value: '' },
];
const items = [
  {
    type: 1,
    content: {
      json: '# G6 H6 · Observabilidad\nSin registros no significa saludable. El inventario configurado se documenta en el runbook; estas consultas no detectan por sí solas un SDK ausente. Latencias calculadas sobre muestras observadas. Resultado 202 indica admisión, no finalización.\nErrores HTTP 5xx provienen de eventos operativos no muestreados; el total de AppRequests es una muestra. ContainerAppHTTPLogs se excluye por privacidad. Para encontrar un incidente use tiempo, servicio, operación, cliente, revisión o categoría, sin requerir CorrelationId. No use datos de usuarios.',
    },
    name: 'context',
  },
  {
    type: 9,
    content: { version: 'KqlParameterItem/1.0', parameters, style: 'pills' },
    name: 'filters',
  },
  ...[
    'signals',
    'http',
    'dependencies',
    'messaging',
    'traces',
    'logs',
    'incidents',
    'ingestion',
  ].map((name) => ({
    type: 3,
    name,
    content: {
      version: 'KqlItem/1.0',
      title: name,
      query: readFileSync(
        new URL(`queries/${name}.kql`, import.meta.url),
        'utf8',
      ).replace(/\r\n?/g, '\n'),
      queryType: 0,
      resourceType: 'microsoft.operationalinsights/workspaces',
      timeContextFromParameter: 'TimeRange',
      visualization: 'table',
    },
  })),
];
writeFileSync(
  new URL('workbook.json', import.meta.url),
  JSON.stringify(
    {
      version: 'Notebook/1.0',
      items,
      isLocked: false,
      fallbackResourceIds: [],
    },
    null,
    2,
  ) + '\n',
);
