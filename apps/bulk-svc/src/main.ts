import { initialize } from '@g6/observability';

await initialize('bulk-svc');
await import('./application.js');
