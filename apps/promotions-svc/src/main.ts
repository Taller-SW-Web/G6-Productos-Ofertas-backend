import { initialize } from '@g6/observability';

await initialize('promotions-svc');
await import('./application.js');
