import { initialize } from '@g6/observability';

await initialize('inventory-svc');
await import('./application.js');
