import { initialize } from '@g6/observability';

await initialize('combos-svc');
await import('./application.js');
