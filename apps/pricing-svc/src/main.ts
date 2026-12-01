import { initialize } from '@g6/observability';

await initialize('pricing-svc');
await import('./application.js');
