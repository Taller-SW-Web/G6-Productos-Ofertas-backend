import { initialize } from '@g6/observability';

await initialize('price-audit-svc');
await import('./application.js');
