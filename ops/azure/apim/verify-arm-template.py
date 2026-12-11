#!/usr/bin/env python3
"""Valida que el ARM compilado materialice el manifiesto APIM suministrado."""

import argparse
import importlib.util
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VAR_REF = re.compile(r"^\[variables\('([^']+)'\)\]$")
FILTER_SPEC = importlib.util.spec_from_file_location("filter_openapi", ROOT / "filter-openapi.py")
FILTER = importlib.util.module_from_spec(FILTER_SPEC)
assert FILTER_SPEC.loader is not None
FILTER_SPEC.loader.exec_module(FILTER)


def resolve_arm_variable(variables: dict, value: object, *, label: str) -> dict:
    """Resuelve un objeto ARM literal o una cadena de alias [variables('...')] sin ciclos ni expresiones ajenas."""
    visited: set[str] = set()
    current = value
    while isinstance(current, str):
        match = VAR_REF.fullmatch(current.strip())
        if not match:
            raise ValueError(f"Expresión ARM no permitida en {label}: {current!r}")
        symbol = match.group(1)
        if symbol in visited:
            raise ValueError(f"Referencia circular en {label}: {symbol}")
        if symbol not in variables:
            raise ValueError(f"Variable ARM inexistente en {label}: {symbol}")
        visited.add(symbol)
        current = variables[symbol]
    if not isinstance(current, dict):
        raise ValueError(f"{label} debe resolver a un objeto JSON")
    return current


def resolve_release_input(variables: dict, label: str, parameter: str, artifact: dict, *, official: bool) -> dict:
    expression = variables.get(label)
    choice = re.fullmatch(
        rf"\[if\(variables\('officialRelease'\), parameters\('{parameter}'\), variables\('([^']+)'\)\)\]",
        str(expression),
    )
    if choice:
        if official:
            return artifact
        expression = f"[variables('{choice[1]}')]"
    elif official:
        raise ValueError(f"{label} no consume el parámetro de la revisión oficial")
    return resolve_arm_variable(variables, expression, label=label)


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def validate(
    template,
    filtered,
    manifest,
    expected_docs_sha,
    expected_gateway_sha,
    *,
    g5_authorized=False,
    official=False,
):
    FILTER.validate_artifact_pair(filtered, manifest)
    filter_metadata = filtered.get("x-apim-filter", {})
    for field, expected in (
        ("docsSha", expected_docs_sha),
        ("gatewaySha", expected_gateway_sha),
    ):
        if manifest.get(field) != expected or filter_metadata.get(field) != expected:
            raise ValueError(f"La procedencia {field} no corresponde a las revisiones integradas")
    resources = template.get("resources", {})
    variables = template.get("variables", {})
    policy = resources.get("operationPolicies")
    if not isinstance(policy, dict):
        raise ValueError("El ARM compilado no contiene operationPolicies")
    if policy.get("type") != "Microsoft.ApiManagement/service/apis/operations/policies":
        raise ValueError("operationPolicies no es un recurso policy de operación APIM")
    if policy.get("copy", {}).get("count") != "[length(variables('authorizedOperations'))]":
        raise ValueError("El bucle de políticas no está ligado a authorizedOperations")
    api_variable = "variables('apiResourceName')" if "apiResourceName" in variables else "parameters('candidateApiName')"
    expected_name = "[format('{0}/{1}/{2}/policy', parameters('apimName'), " + api_variable + ", variables('authorizedOperations')[copyIndex()].apimOperationId)]"
    if policy.get("name") != expected_name:
        raise ValueError("La jerarquía ARM de policy no usa APIM/API/apimOperationId/policy sobre authorizedOperations")
    required_dependencies = {"api", "openIdNamedValue", "issuerNamedValue", "audienceNamedValue"}
    if not required_dependencies.issubset(set(policy.get("dependsOn", []))):
        raise ValueError("Faltan dependencias de API o named values en las políticas")

    compiled_manifest = resolve_release_input(variables, "operationsManifest", "releaseManifest", manifest, official=official)
    if official:
        expected_api_name = "[if(variables('officialRelease'), format('g6-productos-ofertas;rev={0}', parameters('releaseRevision')), parameters('candidateApiName'))]"
        expected_path = "[if(variables('officialRelease'), 'api/v1', parameters('candidateApiPath'))]"
        if variables.get("apiResourceName") != expected_api_name or variables.get("apiPath") != expected_path:
            raise ValueError("El ARM no fija api/v1 sobre una revisión oficial")
        if resources.get("api", {}).get("properties", {}).get("path") != "[variables('apiPath')]":
            raise ValueError("El ARM no usa la ruta oficial calculada")
        shield = resources.get("apiPolicy", {}).get("properties", {}).get("value", "")
        if "variables('releaseAccess')" not in shield or "ip-filter" not in variables.get("releaseAccess", ""):
            raise ValueError("El ARM no conserva la barrera de homologación")
    if compiled_manifest != manifest:
        raise ValueError("El manifiesto compilado no corresponde al artefacto suministrado")
    if not manifest.get("operations"):
        raise ValueError("El manifiesto no contiene operaciones para generar políticas")
    if len(manifest.get("privateOperationIds", [])) != 5:
        raise ValueError("El manifiesto debe excluir exactamente cinco rutas privadas")
    operation_ids = {item["operationId"] for item in manifest["operations"]}
    if operation_ids.intersection(manifest["privateOperationIds"]):
        raise ValueError("Una operación privada está incluida en las políticas")
    if manifest.get("g5EnabledByDefault") is not False:
        raise ValueError("g5EnabledByDefault debe ser siempre false")
    g5_ops = [item for item in manifest["operations"] if item.get("g5OptIn")]
    if not g5_authorized:
        if g5_ops or manifest.get("g5Authorized") is True:
            raise ValueError("El manifiesto habilita rutas G5 sin opt-in autorizado")
    else:
        if manifest.get("g5Flag") is not True or manifest.get("g5Authorized") is not True:
            raise ValueError("Habilitación G5 inconsistente o sin autorización explícita")
        expected_g5 = set(manifest.get("contractInventory", {}).get("g5CandidateIds", []))
        if len(expected_g5) != 4 or {op["operationId"] for op in g5_ops} != expected_g5:
            raise ValueError("ARM debe contener exactamente las cuatro operaciones G5 autorizadas")
    api_resource = resources.get("api", {})
    if api_resource.get("properties", {}).get("value") != "[variables('fixedFilteredOpenApi')]":
        raise ValueError("El recurso API en ARM debe consumir variables('fixedFilteredOpenApi') fijado")
    if variables.get("fixedFilteredOpenApi") != "[string(variables('fixedFilteredOpenApiObject'))]":
        raise ValueError("fixedFilteredOpenApi debe serializar fixedFilteredOpenApiObject")
    compiled_openapi = resolve_release_input(variables, "fixedFilteredOpenApiObject", "releaseOpenApi", filtered, official=official)
    if FILTER.canonical_sha256(compiled_openapi) != manifest.get("filteredOpenApiCanonicalSha256"):
        raise ValueError("El OpenAPI embebido en ARM (fixedFilteredOpenApiObject) no coincide con el SHA canónico del manifiesto")
    if compiled_openapi != filtered:
        raise ValueError("El OpenAPI embebido en ARM no coincide exactamente con gateway-filtered.json")
    if not official and set(manifest.get("excludedUncontractedLegacyOperationIds", [])) != set(FILTER.LEGACY_UNCONTRACTED):
        raise ValueError("Las exclusiones legacy de Pricing no corresponden al contrato")
    if len(filtered.get("paths", {})) == 0:
        raise ValueError("El OpenAPI filtrado está vacío")
    return len(manifest["operations"])


def validate_source_artifacts(
    source_openapi,
    gateway_routes_path,
    g5_routes_path,
    filtered,
    manifest,
    expected_docs_sha,
    expected_gateway_sha,
    *,
    mode="effective",
    security_profile="UNSPECIFIED",
    enabled_providers=None,
    authorized_public_allowlist=None,
    public_provider_exceptions=None,
    enable_g5=False,
    g5_authorized=False,
    allow_human_only_when_m2m_pending=False,
):
    source = FILTER.yaml.safe_load(source_openapi.read_text(encoding="utf-8"))
    g5_routes = FILTER.read_registry(g5_routes_path)
    if len(g5_routes) != 4:
        raise ValueError("El registro integrado debe contener exactamente las cuatro rutas G5")
    effective_publish = mode == "effective"
    generated_filtered, generated_manifest = FILTER.filter_spec(
        source,
        FILTER.read_registry(gateway_routes_path),
        g5_routes,
        enable_g5,
        expected_docs_sha,
        expected_gateway_sha,
        g5_authorized=g5_authorized,
        security_profile=security_profile,
        enabled_providers=enabled_providers or [],
        authorized_public_allowlist=authorized_public_allowlist or [],
        public_provider_exceptions=public_provider_exceptions or [],
        effective_publish=effective_publish,
        allow_human_only_when_m2m_pending=allow_human_only_when_m2m_pending,
    )
    if generated_filtered != filtered or generated_manifest != manifest:
        raise ValueError("Los artefactos APIM no se regeneran exactamente desde Docs y Gateway aprobados")
    if not enable_g5 and (
        {route["operationId"] for route in g5_routes}
        & {operation["operationId"] for operation in manifest["operations"]}
    ):
        raise ValueError("Una ruta G5 aparece en el manifiesto APIM sin opt-in")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--template", type=Path, required=True)
    parser.add_argument("--source-openapi", type=Path)
    parser.add_argument("--gateway-routes", type=Path)
    parser.add_argument("--g5-routes", type=Path)
    parser.add_argument("--expected-docs-sha", required=True)
    parser.add_argument("--expected-gateway-sha", required=True)
    parser.add_argument("--mode", choices=("effective", "candidate", "release-structure"), default="effective")
    parser.add_argument("--security-profile", default="UNSPECIFIED")
    parser.add_argument("--enabled-providers", nargs="*", default=[])
    parser.add_argument("--authorized-public-allowlist", nargs="*", default=[])
    parser.add_argument("--public-provider-exceptions", nargs="*", default=[])
    parser.add_argument("--enable-g5", action="store_true")
    parser.add_argument("--g5-authorized", action="store_true")
    parser.add_argument("--allow-human-only-when-m2m-pending", action="store_true")
    parser.add_argument("--filtered-openapi", type=Path, default=ROOT / "openapi/gateway-filtered.json")
    parser.add_argument("--manifest", type=Path, default=ROOT / "openapi/operation-security.json")
    args = parser.parse_args()
    filtered = load_json(args.filtered_openapi)
    manifest = load_json(args.manifest)
    if args.mode == "release-structure":
        count = validate(load_json(args.template), filtered, manifest, args.expected_docs_sha,
                         args.expected_gateway_sha, g5_authorized=args.g5_authorized, official=True)
        print(f"ARM de revisión oficial: {count} operaciones; estructura verificada")
        return
    if not (args.source_openapi and args.gateway_routes and args.g5_routes):
        parser.error("El modo histórico requiere las tres fuentes del artefacto")
    validate_source_artifacts(
        args.source_openapi,
        args.gateway_routes,
        args.g5_routes,
        filtered,
        manifest,
        args.expected_docs_sha,
        args.expected_gateway_sha,
        mode=args.mode,
        security_profile=args.security_profile,
        enabled_providers=args.enabled_providers,
        authorized_public_allowlist=args.authorized_public_allowlist,
        public_provider_exceptions=args.public_provider_exceptions,
        enable_g5=args.enable_g5,
        g5_authorized=args.g5_authorized,
        allow_human_only_when_m2m_pending=args.allow_human_only_when_m2m_pending,
    )
    count = validate(
        load_json(args.template),
        filtered,
        manifest,
        args.expected_docs_sha,
        args.expected_gateway_sha,
        g5_authorized=args.g5_authorized,
    )
    g5_count = sum(op["g5OptIn"] for op in manifest["operations"])
    print(f"ARM APIM: PASS ({count} políticas; 5 rutas privadas excluidas; {g5_count} operaciones G5)")


if __name__ == "__main__":
    main()
