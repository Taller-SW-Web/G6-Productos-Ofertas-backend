import { initialize } from '@g6/observability';

await initialize('api-gateway');
await import('./application.js');
