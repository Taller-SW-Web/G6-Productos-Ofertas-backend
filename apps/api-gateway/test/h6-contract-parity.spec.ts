import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTRACT_ROUTES } from '../src/routing/contract-routes.js';
import { G5_H5_ROUTES } from '../src/routing/g5-h5-routes.js';
import { H6_ROUTES } from '../src/routing/h6-routes.js';
import { matchContractRoute } from '../src/routing/gateway-proxy.js';

interface ParsedOpenApiOp {
  method: string;
  path: string;
  operationId: string;
  internal: boolean;
  security: string[];
  role: string | null;
  requestTypes: string[];
  responses: Record<string, { codes: string[] }>;
}

describe('Gateway parity with coordinated H6 OpenAPI operations', () => {
  it('registers H6 operations without duplicating H5/G5 routes', () => {
    const h6Ids = H6_ROUTES.map((route) => route.operationId);
    expect(h6Ids).toEqual([
      'subirImagenProducto',
      'reactivarCombo',
      'registrarStockInicial',
      'ajustarStockManual',
    ]);

    const baseIds = new Set(CONTRACT_ROUTES.map((route) => route.operationId));
    const g5Ids = new Set(G5_H5_ROUTES.map((route) => route.operationId));
    for (const id of h6Ids) {
      expect(baseIds.has(id)).toBe(false);
      expect(g5Ids.has(id)).toBe(false);
    }

    const combined = [...CONTRACT_ROUTES, ...G5_H5_ROUTES, ...H6_ROUTES];
    const patternKeys = combined.map(
      (route) => `${route.method} ${route.path.replace(/\{[^}]+\}/g, '{}')}`,
    );
    expect(new Set(patternKeys).size).toBe(patternKeys.length);
  });

  it('enriches runtime Gateway route matching with H6 422 problem codes (IMAGEN_INVALIDA) without mutating frozen CONTRACT_ROUTES', () => {
    const matched = matchContractRoute('POST', '/api/v1/productos');
    expect(matched?.responses['422']?.codes).toContain('IMAGEN_INVALIDA');
    const frozen = CONTRACT_ROUTES.find(
      (route) => route.operationId === 'crearProducto',
    );
    expect(frozen?.responses['422']?.codes).not.toContain('IMAGEN_INVALIDA');
  });

  it('matches the coordinated H6 OpenAPI specification when G6_H6_DOCS_ROOT is provided', () => {
    const docsRoot = process.env.G6_H6_DOCS_ROOT;
    if (!docsRoot) return;
    const openapiPath = resolve(docsRoot, 'contratos/http/openapi.yaml');
    expect(existsSync(openapiPath)).toBe(true);

    const pythonScript = `
import json, sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
ops = []
for p, methods in (doc.get("paths") or {}).items():
    if not isinstance(methods, dict): continue
    for m, op in methods.items():
        if m.lower() not in {"get","post","put","patch","delete","head","options"}: continue
        sec = [next(iter(s.keys())) for s in (op.get("security") or []) if isinstance(s, dict) and s]
        req_types = sorted(((op.get("requestBody") or {}).get("content") or {}).keys())
        xcodes = op.get("x-error-codes") or {}
        resps = {}
        for status in (op.get("responses") or {}).keys():
            resps[str(status)] = {"codes": sorted(str(c) for c in (xcodes.get(str(status)) or []))}
        ops.append({
            "method": m.upper(),
            "path": "/api/v1" + p,
            "operationId": op["operationId"],
            "internal": bool(op.get("x-internal")),
            "security": sorted(sec),
            "role": op.get("x-required-role"),
            "requestTypes": req_types,
            "responses": resps,
        })
print(json.dumps({"version": doc["info"]["version"], "operations": ops}))
`;
    const parsed = JSON.parse(
      execFileSync('python', ['-c', pythonScript, openapiPath], {
        encoding: 'utf8',
      }),
    ) as { version: string; operations: ParsedOpenApiOp[] };

    expect(parsed.version).toBe('0.7.0-rc.3');
    expect(parsed.operations).toHaveLength(161);
    const byId = new Map(parsed.operations.map((o) => [o.operationId, o]));

    for (const route of H6_ROUTES) {
      const op = byId.get(route.operationId);
      expect(
        op,
        `Missing coordinated H6 op ${route.operationId}`,
      ).toBeDefined();
      expect(op!.method).toBe(route.method);
      expect(op!.path).toBe(route.path);
      expect(op!.security).toEqual([...route.security].sort());
      expect(op!.role).toBe(route.role ?? null);
      expect(op!.requestTypes).toEqual([...route.requestTypes].sort());
      expect(Object.keys(op!.responses).sort()).toEqual(
        Object.keys(route.responses).sort(),
      );
    }
  });
});
