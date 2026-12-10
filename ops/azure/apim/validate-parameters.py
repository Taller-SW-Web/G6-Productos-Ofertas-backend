#!/usr/bin/env python3
"""Preflight for an explicitly reviewed APIM parameter document."""

import argparse
from datetime import datetime, timezone
import importlib.util
from ipaddress import IPv4Address
import json
import re
from pathlib import Path
from urllib.parse import urlparse

FILTER_SPEC = importlib.util.spec_from_file_location(
    "filter_openapi", Path(__file__).resolve().with_name("filter-openapi.py")
)
FILTER = importlib.util.module_from_spec(FILTER_SPEC)
assert FILTER_SPEC.loader is not None
FILTER_SPEC.loader.exec_module(FILTER)

RESOURCE_ID = re.compile(r"^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/.+$", re.I)
APPLICATION_INSIGHTS_RESOURCE_ID = re.compile(
    r"^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\.Insights/components/[^/]+$",
    re.I,
)
HOSTNAME = re.compile(
    r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}",
    re.I,
)


def validate_gateway_backend_url(value: str) -> None:
    parsed = urlparse(value)
    hostname = parsed.hostname or ""
    try:
        port = parsed.port
    except ValueError as error:
        raise ValueError("Puerto inválido en gatewayBackendUrl") from error
    if (
        parsed.scheme != "https"
        or not HOSTNAME.fullmatch(hostname)
        or parsed.path != "/api/v1"
        or parsed.query
        or parsed.fragment
        or parsed.username
        or parsed.password
        or (port is not None and not 1 <= port <= 65535)
    ):
        raise ValueError(
            "gatewayBackendUrl debe ser https://<hostname-aprobado>/api/v1 "
            "sin credenciales, query, fragmento ni prefijos adicionales"
        )


def gateway_path_for_public_request(gateway_backend_url: str, public_path: str) -> str:
    validate_gateway_backend_url(gateway_backend_url)
    api_prefix = "/api/v1"
    if not public_path.startswith(api_prefix + "/"):
        raise ValueError("La ruta pública debe comenzar por /api/v1/")
    backend_path = urlparse(gateway_backend_url).path.rstrip("/")
    return backend_path + public_path[len(api_prefix) :]


OPEN_WILDCARD_CIDRS = {"0.0.0.0/0", "*", "::/0"}


def validate_aca_network_evidence(gateway_app: dict, aca_env: dict, expected_cidrs: list[str]) -> None:
    """Valida reglas ACA válidas: Modalidad A (external=false) o Modalidad B (external=true Allow-only)."""
    external = gateway_app.get("external")
    if external is False:
        if aca_env.get("vnetConfiguration") is None:
            raise ValueError("Modalidad A (external=false) requiere vnetConfiguration != null en acaEnvironment")
    elif external is True:
        restrictions = gateway_app.get("ipSecurityRestrictions") or []
        if not restrictions:
            raise ValueError("Modalidad B (external=true) requiere ipSecurityRestrictions Allow-only hacia APIM")
        actions = {r.get("action") for r in restrictions}
        if actions != {"Allow"}:
            raise ValueError(
                "ACA no permite mezclar reglas Allow y Deny: ipSecurityRestrictions debe contener exclusivamente reglas Allow"
            )
        allow_cidrs = [r.get("ipAddressRange") for r in restrictions]
        if any(not c or c in OPEN_WILDCARD_CIDRS for c in allow_cidrs):
            raise ValueError("ipSecurityRestrictions no admite CIDRs vacíos ni abiertos (0.0.0.0/0, *, ::/0)")
        if not set(allow_cidrs).issubset(set(expected_cidrs)):
            raise ValueError("ipSecurityRestrictions contiene CIDRs fuera de expectedApimOriginCidrs")
    else:
        raise ValueError("gatewayApp.external debe ser booleano explícito (true o false)")

    if gateway_app.get("directRoutesBlocked") is not True:
        raise ValueError("Evidencia Azure CLI no acredita bloqueo de rutas directas alternativas")


def validate_official_revision(parameters: dict, manifest: dict) -> None:
    revision = parameters.get("releaseRevision")
    if not isinstance(revision, str) or not re.fullmatch(r"[1-9][0-9]{0,7}", revision) or int(revision) < 2:
        raise ValueError("releaseRevision debe identificar una revisión posterior a la inicial")
    if parameters.get("reuseExistingApim") is not True or parameters.get("environmentTier") != "production":
        raise ValueError("La revisión oficial exige reutilizar APIM y declarar el entorno productivo")
    if parameters.get("deploymentStage") != "effective":
        raise ValueError("La revisión oficial solo admite el despliegue efectivo")
    test_ips = parameters.get("releaseTestIps")
    if not isinstance(test_ips, list) or not test_ips:
        raise ValueError("Faltan las IPs exactas de homologación")
    for ip in test_ips:
        if not isinstance(ip, str) or not IPv4Address(ip).is_global:
            raise ValueError("La IP de homologación debe ser una dirección pública exacta")
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", str(parameters.get("expectedGatewayDigest", ""))):
        raise ValueError("Falta el digest de la imagen activa del Gateway")
    if not re.fullmatch(r"api-gateway--[a-z0-9-]+", str(parameters.get("expectedGatewayRevision", ""))):
        raise ValueError("Falta la revisión activa del Gateway")
    if not isinstance(parameters.get("g7RegistrationAnnotationsReviewed"), bool) or not parameters["g7RegistrationAnnotationsReviewed"]:
        raise ValueError("Falta revisar las anotaciones G7 contra la evidencia")
    parity = manifest.get("gatewayParity")
    if not isinstance(parity, dict) or parity.get("discrepancies") != {}:
        raise ValueError("La revisión oficial exige un inventario sin discrepancias de Gateway")
    registry = manifest.get("gatewayStaticRegistry", {})
    expected = registry.get("baseOperationCount", 0) + (
        registry.get("g5OverlayCount", 0) if manifest.get("g5Flag") else 0
    )
    rows = manifest.get("operations", [])
    if not expected or len(rows) != expected or not all(op.get("environmentEnabled") is True for op in rows):
        raise ValueError("La revisión oficial requiere el inventario habilitado completo")
    private_ids = set(manifest.get("privateOperationIds", []))
    if private_ids & {op["operationId"] for op in rows}:
        raise ValueError("El inventario oficial contiene operaciones internas")


def validate(
    parameters: dict,
    filtered_openapi: dict,
    manifest: dict,
    *,
    expected_docs_sha: str,
    expected_gateway_sha: str,
    max_evidence_age_hours: int = 24,
) -> None:
    if not expected_docs_sha or not expected_gateway_sha:
        raise ValueError("expected_docs_sha y expected_gateway_sha son obligatorios")

    deployment_stage = parameters.get("deploymentStage", "effective")
    if deployment_stage not in {"infrastructure", "effective"}:
        raise ValueError("deploymentStage debe ser 'infrastructure' o 'effective'")

    is_effective = deployment_stage == "effective"
    official = bool(parameters.get("releaseRevision"))
    if official:
        validate_official_revision(parameters, manifest)
    if is_effective and (
        manifest.get("publicationMode") != "effective"
        or manifest.get("effectivePublication", {}).get("authorized") is not True
    ):
        raise ValueError(
            "Publicación efectiva bloqueada: se requiere publicationMode='effective' y effectivePublication.authorized=true "
            f"({manifest.get('effectivePublication', {}).get('blockedReasons', [])})"
        )

    required_keys = [
        "environmentTier",
        "expectedSubscriptionId",
        "expectedResourceGroup",
        "expectedEnvironment",
        "expectedGatewayResourceId",
        "apimSubnetResourceId",
        "gatewayBackendUrl",
        "azureCliEvidencePath",
        "operationalApprovalRef",
        "g7Issuer",
        "g7OpenIdConfigurationUrl",
        "g7Audience",
        "corsAllowedOrigins",
        "burstCalls",
        "burstWindowSeconds",
        "quotaCalls",
        "quotaWindowSeconds",
        "rateProfiles",
        "applicationInsightsResourceId",
        "applicationInsightsConnectionString",
        "expectedOperationSetSha256",
        "expectedFilteredOpenApiSha256",
    ]
    if not official:
        required_keys.extend(["candidateApiName", "candidateApiPath"])
    if is_effective and not official:
        required_keys.append("expectedApimOriginCidrs")

    for key in required_keys:
        if key not in parameters:
            raise ValueError(f"Falta parámetro obligatorio: {key}")

    if not official:
        if not isinstance(parameters["candidateApiName"], str) or not re.fullmatch(
            r"g6-h5-[a-z0-9-]{1,60}", parameters["candidateApiName"]
        ):
            raise ValueError("candidateApiName debe ser un ID aislado g6-h5-*")
        if not isinstance(parameters["candidateApiPath"], str) or not re.fullmatch(
            r"h5-[a-z0-9-]+/api/v1", parameters["candidateApiPath"]
        ):
            raise ValueError("candidateApiPath debe estar bajo h5-*/api/v1")

    tier = parameters["environmentTier"]
    if tier not in {"lab", "production"}:
        raise ValueError("environmentTier debe ser 'lab' o 'production'")

    if not isinstance(parameters["operationalApprovalRef"], str) or not parameters["operationalApprovalRef"].strip():
        raise ValueError("Falta operationalApprovalRef aprobado por Castilla/Infra")

    expected_cidrs = parameters.get("expectedApimOriginCidrs", [])
    if is_effective and not official and (
        not isinstance(expected_cidrs, list)
        or not expected_cidrs
        or any(not isinstance(c, str) or not c.strip() for c in expected_cidrs)
    ):
        raise ValueError("expectedApimOriginCidrs debe ser una lista no vacía de CIDRs APIM autorizados")

    cli_evidence_path = Path(str(parameters["azureCliEvidencePath"]))
    if not cli_evidence_path.exists() or cli_evidence_path.stat().st_size == 0:
        raise ValueError(
            "Deployment bloqueado: falta evidencia verificable de Azure CLI en azureCliEvidencePath"
        )
    cli_evidence = json.loads(cli_evidence_path.read_text(encoding="utf-8"))
    for req_field in ("subscriptionId", "resourceGroup", "environment", "capturedAtUtc", "sourceCommand", "acaEnvironment", "gatewayApp"):
        if not cli_evidence.get(req_field):
            raise ValueError(f"Evidencia Azure CLI incompleta: falta {req_field}")
    if cli_evidence["subscriptionId"] != parameters["expectedSubscriptionId"]:
        raise ValueError("subscriptionId de evidencia Azure CLI no coincide con expectedSubscriptionId")
    if cli_evidence["resourceGroup"] != parameters["expectedResourceGroup"]:
        raise ValueError("resourceGroup de evidencia Azure CLI no coincide con expectedResourceGroup")
    if cli_evidence["environment"] != parameters["expectedEnvironment"]:
        raise ValueError("environment de evidencia Azure CLI no coincide con expectedEnvironment")
    if not str(cli_evidence["sourceCommand"]).strip().startswith("az "):
        raise ValueError("Evidencia Azure CLI debe registrar comando az de solo lectura")
    captured_at = datetime.fromisoformat(str(cli_evidence["capturedAtUtc"]).replace("Z", "+00:00"))
    age_hours = (datetime.now(timezone.utc) - captured_at).total_seconds() / 3600.0
    if age_hours < 0 or age_hours > max_evidence_age_hours:
        raise ValueError("Evidencia Azure CLI caducada o con fecha inválida")
    gateway_app = cli_evidence["gatewayApp"]
    if gateway_app.get("resourceId") != parameters["expectedGatewayResourceId"]:
        raise ValueError("gatewayApp.resourceId de evidencia Azure CLI no coincide con expectedGatewayResourceId")
    if official:
        gateway_url = urlparse(parameters["gatewayBackendUrl"])
        if (
            gateway_app.get("external") is not True
            or gateway_app.get("allowInsecure") is not False
            or gateway_app.get("fqdn") != gateway_url.hostname
            or gateway_app.get("revision") != parameters["expectedGatewayRevision"]
            or gateway_app.get("imageDigest") != parameters["expectedGatewayDigest"]
            or gateway_app.get("g5Enabled") is not manifest.get("g5Flag")
        ):
            raise ValueError("La revisión oficial difiere de la evidencia vigente del Gateway")
    elif is_effective:
        validate_aca_network_evidence(gateway_app, cli_evidence["acaEnvironment"], expected_cidrs)

    if manifest.get("docsSha") != expected_docs_sha:
        raise ValueError("docsSha del manifiesto no coincide con el SHA aprobado")
    if manifest.get("gatewaySha") != expected_gateway_sha:
        raise ValueError("gatewaySha del manifiesto no coincide con el SHA aprobado")

    if parameters["expectedOperationSetSha256"] != manifest.get("operationSetSha256"):
        raise ValueError("expectedOperationSetSha256 no coincide con el manifiesto efectivo")
    if parameters["expectedFilteredOpenApiSha256"] != manifest.get("filteredOpenApiCanonicalSha256"):
        raise ValueError("expectedFilteredOpenApiSha256 no coincide con el OpenAPI filtrado")

    if not APPLICATION_INSIGHTS_RESOURCE_ID.fullmatch(
        parameters["applicationInsightsResourceId"]
    ):
        raise ValueError(
            "applicationInsightsResourceId debe identificar un componente Microsoft.Insights"
        )
    if (
        not isinstance(parameters["applicationInsightsConnectionString"], str)
        or not parameters["applicationInsightsConnectionString"].strip()
    ):
        raise ValueError("Falta applicationInsightsConnectionString segura")

    for key in ("apimSubnetResourceId",):
        if not RESOURCE_ID.fullmatch(parameters[key]):
            raise ValueError(f"Resource ID inválido: {key}")

    validate_gateway_backend_url(parameters["gatewayBackendUrl"])
    for key in ("g7OpenIdConfigurationUrl",):
        url = urlparse(parameters[key])
        if url.scheme != "https" or not url.hostname:
            raise ValueError(f"Se requiere URL HTTPS absoluta: {key}")
    for key in ("g7Issuer", "g7Audience"):
        if not isinstance(parameters[key], str) or not parameters[key].strip():
            raise ValueError(f"Parámetro vacío: {key}")

    origins = parameters["corsAllowedOrigins"]
    if not isinstance(origins, list) or not origins:
        raise ValueError("corsAllowedOrigins debe contener orígenes explícitos")
    for origin in origins:
        parsed = urlparse(origin)
        if (
            "*" in origin
            or parsed.scheme not in {"https", "http"}
            or not parsed.hostname
            or parsed.path not in {"", "/"}
            or parsed.query
            or parsed.fragment
            or parsed.username
            or parsed.password
        ):
            raise ValueError("Origen CORS inválido o wildcard")

    for key in ("burstCalls", "burstWindowSeconds", "quotaCalls", "quotaWindowSeconds"):
        if not isinstance(parameters[key], int) or isinstance(parameters[key], bool) or parameters[key] < 1:
            raise ValueError(f"Debe ser entero positivo: {key}")
    if parameters["burstWindowSeconds"] > 300:
        raise ValueError("burstWindowSeconds no puede exceder 300 segundos")
    if parameters["quotaWindowSeconds"] < 300:
        raise ValueError("quotaWindowSeconds debe ser de al menos 300 segundos")
    if "rateProfiles" in parameters:
        profiles = parameters["rateProfiles"]
        if not isinstance(profiles, dict):
            raise ValueError("rateProfiles debe ser un objeto")
        missing_profiles = FILTER.KNOWN_RATE_PROFILES - profiles.keys()
        if missing_profiles:
            raise ValueError(f"Faltan perfiles de límites obligatorios: {sorted(missing_profiles)}")
        for profile_name, profile in profiles.items():
            if not isinstance(profile, dict):
                raise ValueError(f"Perfil inválido: {profile_name}")
            for metric in ("burstCalls", "burstWindowSeconds", "quotaCalls", "quotaWindowSeconds"):
                val = profile.get(metric)
                if not isinstance(val, int) or isinstance(val, bool) or val < 1:
                    raise ValueError(f"Valor inválido {metric} en perfil {profile_name}")
            if profile["burstWindowSeconds"] > 300:
                raise ValueError(f"burstWindowSeconds > 300 en perfil {profile_name}")
            if profile["quotaWindowSeconds"] < 300:
                raise ValueError(f"quotaWindowSeconds < 300 en perfil {profile_name}")
            concurrency = profile.get("maxConcurrency", 0)
            if not isinstance(concurrency, int) or isinstance(concurrency, bool) or concurrency < 0:
                raise ValueError(f"maxConcurrency inválido en perfil {profile_name}")
    if parameters["expectedFilteredOpenApiSha256"] != FILTER.canonical_sha256(filtered_openapi):
        raise ValueError("expectedFilteredOpenApiSha256 no coincide con el contenido de gateway-filtered.json")
    FILTER.validate_artifact_pair(filtered_openapi, manifest)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("parameters", type=Path, help="JSON local entregado para revisión")
    parser.add_argument("--openapi", type=Path, required=True, help="OpenAPI JSON filtrado")
    parser.add_argument("--compact-openapi", type=Path, required=False, help="OpenAPI compacto para Bicep loadJsonContent")
    parser.add_argument("--manifest", type=Path, required=True, help="Manifiesto generado junto al OpenAPI")
    parser.add_argument("--expected-docs-sha", required=True, help="SHA aprobado de Docs")
    parser.add_argument("--expected-gateway-sha", required=True, help="SHA aprobado de Backend Gateway")
    args = parser.parse_args()
    filtered_openapi = json.loads(args.openapi.read_text(encoding="utf-8"))
    compact_path = args.compact_openapi or args.openapi.with_name(f"{args.openapi.stem}.compact.json")
    if not compact_path.exists():
        raise ValueError(f"Falta artefacto compacto de despliegue: {compact_path}")
    compact_text = compact_path.read_text(encoding="utf-8")
    if len(compact_text) > FILTER.BICEP_LOAD_JSON_MAX_CHARS:
        raise ValueError(f"OpenAPI compacto excede el límite de Bicep loadJsonContent ({FILTER.BICEP_LOAD_JSON_MAX_CHARS})")
    compact_openapi = json.loads(compact_text)
    if FILTER.canonical_sha256(compact_openapi) != FILTER.canonical_sha256(filtered_openapi):
        raise ValueError("El OpenAPI compacto de despliegue no coincide con el OpenAPI filtrado aprobado")
    validate(
        json.loads(args.parameters.read_text(encoding="utf-8")),
        filtered_openapi,
        json.loads(args.manifest.read_text(encoding="utf-8")),
        expected_docs_sha=args.expected_docs_sha,
        expected_gateway_sha=args.expected_gateway_sha,
    )
    print("Parámetros APIM: PASS (validación local, sin acceso a Azure)")


if __name__ == "__main__":
    main()
