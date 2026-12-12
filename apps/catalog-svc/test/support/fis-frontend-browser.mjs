// Opt-in FIS-16: unmodified Frontend against disposable Catalog/Gateway HTTP.
import { readFile } from 'node:fs/promises';
import { resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'));
if (!isAbsolute(fixture.frontend))
  throw new Error('ABSOLUTE_FRONTEND_REQUIRED');
const api = new URL(fixture.apiOrigin);
if (api.protocol !== 'http:' || api.hostname !== '127.0.0.1')
  throw new Error('DISPOSABLE_LOOPBACK_API_REQUIRED');
const load = (file) =>
  import(pathToFileURL(resolve(fixture.frontend, file)).href);
const { createServer } = await load('node_modules/vite/dist/node/index.js');
const { chromium, expect } = await load(
  'node_modules/@playwright/test/index.mjs',
);
process.env.CATALOG_REAL_GATEWAY_ORIGIN = api.origin;
const server = await createServer({
  root: fixture.frontend,
  configFile: resolve(
    fixture.frontend,
    'tests/harness/vite.catalog-real.config.ts',
  ),
  server: { host: '127.0.0.1', port: 0, strictPort: false },
});
let browser;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  await page.addInitScript(
    ({ jwt, apiOrigin }) => {
      window.__G6_CATALOG_E2E_JWT__ = jwt;
      window.__G6_CATALOG_E2E_API_ORIGIN__ = apiOrigin;
      window.__G6_CATALOG_E2E_CORRELATION__ =
        '00000000-0000-4000-8000-000000000050';
    },
    { jwt: fixture.jwt, apiOrigin: origin },
  );
  for (const child of fixture.children) {
    const path = `/productos/${fixture.productId}/variantes/${child.variant_id}`;
    await page.goto(
      `${origin}/tests/harness/catalog-http-real.html?path=${encodeURIComponent(path)}`,
    );
    await page.reload();
    await page
      .getByRole('button', { name: 'Activar Variante', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog
        .locator('li')
        .filter({ hasText: 'Medidas (peso, largo, ancho y alto)' }),
    ).toContainText('Completo', { timeout: 30000 });
    await expect(
      dialog.getByText('Completa las medidas antes de continuar.', {
        exact: true,
      }),
    ).toHaveCount(0);
    await page.goto(
      `${origin}/tests/harness/catalog-http-real.html?path=${encodeURIComponent(path + '/preparacion')}`,
    );
    await expect(
      page
        .locator('li')
        .filter({ hasText: 'Perfil físico completo (kg / cm)' }),
    ).toContainText('Completo', { timeout: 30000 });
  }
  console.info(
    'FIS-16 PASS: Chromium 1440px, recarga, mapper, preparación y modal completos para M/L; Frontend sin cambios.',
  );
} finally {
  await browser?.close();
  await server.close();
}
