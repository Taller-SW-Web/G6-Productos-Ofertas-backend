import { initialize } from '@g6/observability';

await initialize('catalog-svc');
await import('./application.js');
