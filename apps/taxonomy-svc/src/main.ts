import { initialize } from '@g6/observability';

await initialize('taxonomy-svc');
await import('./application.js');
