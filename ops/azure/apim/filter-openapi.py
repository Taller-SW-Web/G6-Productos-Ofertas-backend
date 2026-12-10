#!/usr/bin/env python3
"""Build an APIM OpenAPI document and enriched fail-closed security manifest from Gateway registries."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import re
from pathlib import Path

import yaml

HTTP_METHODS = {"get", "post", "put", "patch", "delete", "options", "head"}
BICEP_LOAD_JSON_MAX_CHARS = 1_048_576
METHOD_PROP = re.compile(r"method:\s*['\"]([A-Z]+)['\"]")
PATH_PROP = re.compile(r"path:\s*['\"]([^'\"]+)['\"]")
OP_ID_PROP = re.compile(r"operationId:\s*['\"]([A-Za-z0-9_.-]+)['\"]")
SERVICE_PROP = re.compile(r"service:\s*['\"]([a-z0-9-]+)['\"]")
ROLE_PROP = re.compile(r"role:\s*['\"]([A-Za-z0-9_.-]+)['\"]")
LEGACY_UNCONTRACTED = {
    "obtenerDefinicionPrecioProductoAdministracion",
    "obtenerDefinicionPrecioSkuAdministracion",
}
KNOWN_SECURITY_SCHEMES = {"userBearer", "serviceBearer"}
KNOWN_SECURITY_PROFILES = {"UNSPECIFIED", "G7_AUTHENTICATED"}
KNOWN_RATE_PROFILES = {
    "commercial_read",
    "admin_read",
    "business_write",
    "multipart_import",
    "expensive_export",
    "g5_protected",
}


def _scan_route_blocks(contents: str) -> list[str]:
    stripped = contents.lstrip()
    if stripped.startswith("["):
        start = contents.find("[")
    else:
        assign_match = re.search(r"=\s*\[", contents)
        start = assign_match.end() - 1 if assign_match else contents.find("[")
    if start == -1:
        return []
    blocks: list[str] = []
    depth = 0
    block_start = -1
    quote: str | None = None
    escaped = False
    for idx in range(start + 1, len(contents)):
        ch = contents[idx]
        if escaped:
            escaped = False
            continue
        if quote:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
        elif ch == "{":
            if depth == 0:
                block_start = idx
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0 and block_start != -1:
                blocks.append(contents[block_start : idx + 1])
                block_start = -1
        elif ch == "]" and depth == 0:
            break
    return blocks


def _registry_strings(block: str, key: str) -> list[str]:
    match = re.search(rf"^\s*{key}:\s*\[([^\]]*)\]", block, re.MULTILINE)
    if match is None:
        if re.search(rf"^\s*{key}:", block, re.MULTILINE):
            raise ValueError(f"El registro debe declarar {key} como una lista literal")
        return []
    entries = [value.strip() for value in match[1].split(",") if value.strip()]
    return [_registry_literal(value, key) for value in entries]


def _registry_literal(value: str, key: str) -> str:
    if not re.fullmatch(r"""(['"])[A-Za-z0-9.:/+_-]+\1""", value):
        raise ValueError(f"El registro debe declarar {key} como un valor literal")
    return value[1:-1]


def _runtime_metadata(block: str, role: str | None) -> dict:
    def scalar(key: str) -> str | None:
        match = re.search(rf"^\s*{key}:\s*([^,\n]+),", block, re.MULTILINE)
        return _registry_literal(match[1].strip(), key) if match else None

    if not re.search(r"^\s*security:\s*\[", block, re.MULTILINE):
        raise ValueError("El registro debe declarar security por operación")
    schemes = _registry_strings(block, "security")
    introspection = re.search(r"^\s*introspection:\s*(true|false),", block, re.MULTILINE)
    if introspection is None:
        raise ValueError("El registro debe declarar introspection por operación")
    scope = scalar("scope")
    return {
        "schemes": sorted(schemes),
        "roles": [role or "GESTOR_COMERCIAL"] if "userBearer" in schemes else [],
        "scopes": [scope] if scope else [],
        "audience": scalar("audience"),
        "clients": sorted(_registry_strings(block, "clients")),
        "introspection": introspection[1] == "true",
        "requestTypes": sorted(_registry_strings(block, "requestTypes")),
    }


def read_registry(path: Path, *, export_name: str | None = None) -> list[dict]:
    contents = path.read_text(encoding="utf-8")
    if export_name:
        declaration = re.search(
            rf"\bexport\s+const\s+{re.escape(export_name)}\b[^=]*=\s*(\[)",
            contents,
        )
        if declaration is None:
            raise ValueError(f"No se encontró el registro exportado {export_name} en {path}")
        contents = contents[declaration.start(1):]
    entries = []
    for block in _scan_route_blocks(contents):
        method_match = METHOD_PROP.search(block)
        path_match = PATH_PROP.search(block)
        op_match = OP_ID_PROP.search(block)
        if not (method_match and path_match and op_match):
            raise ValueError(f"Entrada de registro malformada en {path}: {block[:80]}")
        service_match = SERVICE_PROP.search(block)
        role_match = ROLE_PROP.search(block)
        entries.append(
            {
                "method": method_match.group(1),
                "path": path_match.group(1),
                "operationId": op_match.group(1),
                **({"service": service_match.group(1)} if service_match else {}),
                **({"role": role_match.group(1)} if role_match else {}),
                **(
                    {"gatewaySecurity": _runtime_metadata(block, role_match[1] if role_match else None)}
                    if export_name else {}
                ),
            }
        )
    operation_ids = [entry["operationId"] for entry in entries]
    if not entries:
        raise ValueError(f"No se encontraron operationId en {path}")
    if len(operation_ids) != len(set(operation_ids)):
        raise ValueError(f"operationId duplicado en {path}")
    return entries


def read_proxy_registries(proxy: Path) -> tuple[list[dict], list[dict]]:
    """Follow the two route arrays that matchContractRoute actually uses."""
    contents = proxy.read_text(encoding="utf-8")
    imports = {
        name.strip(): module
        for names, module in re.findall(
            r"""import\s+\{([^{}]+)\}\s+from\s+['"]\./([\w-]+)\.js['"]""",
            contents,
        )
        for name in names.split(",")
        if re.fullmatch(r"\w+", name.strip())
    }

    def routed_arrays(name: str) -> list[str]:
        match = re.search(rf"\bconst\s+{name}\s*=\s*\[([^\]]+)\]", contents)
        if match is None:
            raise ValueError(f"No se encontró el registro de rutas {name} en {proxy}")
        entries = [entry.strip() for entry in match[1].split(",") if entry.strip()]
        if not entries or any(not re.fullmatch(r"\.\.\.\w+", entry) for entry in entries):
            raise ValueError(f"Formato de registro de rutas desconocido en {name}")
        names = [entry[3:] for entry in entries]
        if len(names) != len(set(names)) or not set(names) <= imports.keys():
            raise ValueError(f"Importaciones de registros incompletas o duplicadas en {name}")
        return names

    base = routed_arrays("routes")
    with_g5 = routed_arrays("routesWithG5H5")
    if [name for name in with_g5 if name in base] != base:
        raise ValueError("El perfil G5 debe preservar los registros base y su orden")

    def load(names: list[str]) -> list[dict]:
        return [
            entry for name in names
            for entry in read_registry(proxy.with_name(f"{imports[name]}.ts"), export_name=name)
        ]

    return load(base), load([name for name in with_g5 if name not in base])


def gateway_parity_differences(gateway: dict, contract: dict, metadata: dict) -> list[str]:
    """Assess the documented security alternative against the deployed routing registration."""
    contract_fields = {
        "schemes": metadata["authSchemes"],
        "roles": metadata["roles"],
        "scopes": metadata["scopes"],
        "audience": metadata["audience"],
        "clients": metadata["allowedClients"],
        "introspection": metadata["introspectionRequired"],
        "requestTypes": sorted((contract.get("requestBody") or {}).get("content", {})),
    }
    return [key for key, value in contract_fields.items() if gateway[key] != value]


def normalize_apim_operation_id(operation_id: str) -> str:
    normalized = re.sub(r"[^a-z0-9]+", "-", operation_id.lower()).strip("-")[:76]
    if not normalized or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", normalized):
        raise ValueError(f"operationId incompatible con APIM: {operation_id!r}")
    return normalized


def canonical_sha256(value: object) -> str:
    canonical = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _extract_security_schemes(operation: dict, source: dict) -> list[str]:
    raw = operation["security"] if "security" in operation else source.get("security", [])
    schemes: list[str] = []
    if not isinstance(raw, list):
        raise ValueError(f"security inválido en {operation.get('operationId')}")
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError(f"Entrada security inválida en {operation.get('operationId')}")
        for scheme_name in item.keys():
            if scheme_name not in KNOWN_SECURITY_SCHEMES:
                raise ValueError(
                    f"Esquema de seguridad desconocido {scheme_name!r} en {operation.get('operationId')}"
                )
            if scheme_name not in schemes:
                schemes.append(scheme_name)
    return sorted(schemes)


def _as_string_list(value: object) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value.strip()] if value.strip() else []
    if isinstance(value, list):
        return [str(v).strip() for v in value if str(v).strip()]
    raise ValueError(f"Se esperaba cadena o lista de cadenas, recibido: {value!r}")


def _derive_rate_profile(
    operation_id: str,
    method: str,
    path: str,
    operation: dict,
    roles: list[str],
    is_g5: bool,
) -> str:
    if is_g5:
        return "g5_protected"
    request_content = operation.get("requestBody", {}).get("content", {})
    if isinstance(request_content, dict) and "multipart/form-data" in request_content:
        return "multipart_import"
    responses = operation.get("responses", {})
    has_csv_or_binary = any(
        isinstance(resp, dict)
        and isinstance(resp.get("content"), dict)
        and any(
            mt in resp["content"]
            for mt in (
                "text/csv",
                "application/octet-stream",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        )
        for resp in responses.values()
    )
    lowered_id = operation_id.lower()
    if has_csv_or_binary or "exportar" in lowered_id or "reporte" in lowered_id:
        return "expensive_export"
    if method.upper() in {"POST", "PUT", "PATCH", "DELETE"}:
        return "business_write"
    if "/administracion" in path or "GESTOR_COMERCIAL" in roles:
        return "admin_read"
    return "commercial_read"


def _derive_exposure_profile(
    identity_type: str,
    path: str,
    roles: list[str],
    is_g5: bool,
) -> str:
    if is_g5:
        return "g5_protected"
    if identity_type == "public":
        return "public_read"
    if identity_type == "m2m":
        return "m2m_partner"
    if identity_type == "human_or_m2m":
        return "human_or_m2m_partner"
    if "/administracion" in path or "GESTOR_COMERCIAL" in roles:
        return "admin"
    return "commercial"


def extract_operation_security_metadata(
    operation_id: str,
    method: str,
    path: str,
    operation: dict,
    source: dict,
    is_g5: bool,
    *,
    service_name: str | None = None,
    gateway_role: str | None = None,
    enabled_providers: set[str] | None = None,
    authorized_public_allowlist: set[str] | None = None,
    public_provider_exceptions: set[str] | None = None,
    security_profile: str = "UNSPECIFIED",
    g5_authorized: bool = False,
    allow_human_only_when_m2m_pending: bool = False,
) -> tuple[dict, str | None]:
    auth_schemes = _extract_security_schemes(operation, source)
    has_human = "userBearer" in auth_schemes
    has_m2m = "serviceBearer" in auth_schemes
    if has_human and has_m2m:
        identity_type = "human_or_m2m"
    elif has_m2m:
        identity_type = "m2m"
    elif has_human:
        identity_type = "human"
    else:
        identity_type = "public"

    scopes = sorted(_as_string_list(operation.get("x-required-scope")))
    roles = sorted(_as_string_list(operation.get("x-required-role")))
    allowed_clients = sorted(_as_string_list(operation.get("x-allowed-client-ids")))
    audience = operation.get("x-service-audience")
    if audience is not None and not isinstance(audience, str):
        raise ValueError(f"x-service-audience inválido en {operation_id}")
    audience = audience.strip() if isinstance(audience, str) and audience.strip() else None

    introspection_mode = operation.get("x-auth-validation")
    if introspection_mode is not None and introspection_mode not in {"introspection", "jwks"}:
        raise ValueError(f"x-auth-validation desconocido en {operation_id}: {introspection_mode!r}")
    introspection_required = introspection_mode == "introspection"

    # APIM-R4-03: paridad de roles humanos APIM/Gateway (predeterminado GESTOR_COMERCIAL cuando falta)
    effective_human_roles = list(roles) if roles else (["GESTOR_COMERCIAL"] if has_human else [])
    if gateway_role and has_human and gateway_role not in effective_human_roles:
        raise ValueError(
            f"Discrepancia explícita de rol entre Docs y Gateway para {operation_id}: "
            f"Docs={effective_human_roles}, Gateway={gateway_role}"
        )

    security_alternatives: list[dict] = []
    if has_human:
        security_alternatives.append(
            {
                "scheme": "userBearer",
                "identityType": "human",
                "issuerRequired": True,
                "audienceRequired": False,
                "audience": None,
                "scopes": [],
                "roles": effective_human_roles,
                "allowedClients": [],
                "introspectionRequired": introspection_required,
            }
        )
    if has_m2m:
        if not audience:
            raise ValueError(f"Falta x-service-audience obligatorio para operación M2M: {operation_id}")
        if not scopes:
            raise ValueError(f"Falta x-required-scope obligatorio para operación M2M: {operation_id}")
        security_alternatives.append(
            {
                "scheme": "serviceBearer",
                "identityType": "m2m",
                "issuerRequired": True,
                "audienceRequired": True,
                "audience": audience,
                "scopes": scopes,
                "roles": [],
                "allowedClients": allowed_clients,
                "clientAllowlistStatus": "CONTRACT_DEFINED" if allowed_clients else "PENDING_G7_ALLOWLIST",
                "introspectionRequired": introspection_required,
            }
        )

    client_allowlist_status = (
        "CONTRACT_DEFINED"
        if allowed_clients
        else ("PENDING_G7_ALLOWLIST" if has_m2m else "NOT_APPLICABLE")
    )
    audience_required = identity_type == "m2m"
    rate_profile = _derive_rate_profile(operation_id, method, path, operation, roles, is_g5)
    exposure_profile = _derive_exposure_profile(identity_type, path, roles, is_g5)

    # APIM-R3-01 & APIM-R3-07: evaluación fail-closed por operación individual
    effective_identity_type = identity_type
    effective_auth_schemes = list(auth_schemes)
    effective_alternatives = list(security_alternatives)
    effective_audience_required = audience_required
    m2m_alternative_excluded_reason: str | None = None

    exclusion_reason: str | None = None
    if is_g5 and not g5_authorized:
        exclusion_reason = "G5_NOT_AUTHORIZED"
    elif identity_type == "public":
        if not authorized_public_allowlist or operation_id not in authorized_public_allowlist:
            exclusion_reason = "PUBLIC_NOT_IN_ALLOWLIST"
        elif (
            (not enabled_providers or not service_name or service_name not in enabled_providers)
            and (not public_provider_exceptions or operation_id not in public_provider_exceptions)
        ):
            exclusion_reason = "PROVIDER_NOT_ENABLED"
    else:
        if security_profile == "UNSPECIFIED":
            exclusion_reason = "NO_SECURITY_PROFILE"
        elif not enabled_providers or not service_name or service_name not in enabled_providers:
            exclusion_reason = "PROVIDER_NOT_ENABLED"
        elif has_m2m and client_allowlist_status == "PENDING_G7_ALLOWLIST":
            if identity_type == "human_or_m2m" and allow_human_only_when_m2m_pending:
                # Excluir explícitamente la alternativa M2M pendiente sin ampliar seguridad
                effective_identity_type = "human"
                effective_auth_schemes = ["userBearer"]
                effective_alternatives = [alt for alt in security_alternatives if alt["scheme"] == "userBearer"]
                effective_audience_required = False
                m2m_alternative_excluded_reason = "PENDING_G7_ALLOWLIST"
            else:
                exclusion_reason = "PENDING_G7_ALLOWLIST"

    env_enabled = exclusion_reason is None

    return {
        "operationId": operation_id,
        "apimOperationId": normalize_apim_operation_id(operation_id),
        "method": method.upper(),
        "path": path,
        "service": service_name,
        "secured": bool(effective_auth_schemes),
        "authSchemes": effective_auth_schemes,
        "identityType": effective_identity_type,
        "securityAlternatives": effective_alternatives,
        "issuerRequired": bool(effective_auth_schemes),
        "audienceRequired": effective_audience_required,
        "audience": audience if "serviceBearer" in effective_auth_schemes else None,
        "scopes": scopes if "serviceBearer" in effective_auth_schemes else [],
        "roles": effective_human_roles if "userBearer" in effective_auth_schemes else [],
        "allowedClients": allowed_clients if "serviceBearer" in effective_auth_schemes else [],
        "clientAllowlistStatus": client_allowlist_status,
        "m2mAlternativeExcludedReason": m2m_alternative_excluded_reason,
        "introspectionRequired": introspection_required,
        "exposureProfile": exposure_profile,
        "rateProfile": rate_profile,
        "environmentEnabled": env_enabled,
        "g5OptIn": is_g5,
    }, exclusion_reason


def operation_records(spec: dict) -> list[dict]:
    records = []
    for path, path_item in spec.get("paths", {}).items():
        if not isinstance(path_item, dict):
            continue
        for method, operation in path_item.items():
            if method.lower() not in HTTP_METHODS or not isinstance(operation, dict):
                continue
            records.append(
                {
                    "operationId": operation.get("operationId"),
                    "method": method.upper(),
                    "path": path,
                    "secured": bool(
                        operation["security"]
                        if "security" in operation
                        else spec.get("security", [])
                    ),
                }
            )
    return sorted(records, key=lambda item: (item["operationId"] or "", item["method"], item["path"]))


def validate_artifact_pair(filtered: dict, manifest: dict) -> None:
    expected = [
        {
            "operationId": operation["operationId"],
            "method": operation["method"],
            "path": operation["path"],
            "secured": operation["secured"],
        }
        for operation in manifest.get("operations", [])
    ]
    if operation_records(filtered) != sorted(
        expected, key=lambda item: (item["operationId"], item["method"], item["path"])
    ):
        raise ValueError("El manifiesto no corresponde al conjunto método/ruta/operationId del OpenAPI filtrado")
    if canonical_sha256(filtered) != manifest.get("filteredOpenApiCanonicalSha256"):
        raise ValueError("OpenAPI filtrado distinto del SHA declarado por el manifiesto")
    operation_set_hash = canonical_sha256(operation_records(filtered))
    if operation_set_hash != manifest.get("operationSetSha256"):
        raise ValueError("operationSetSha256 no corresponde al conjunto importado")
    if filtered.get("x-apim-filter", {}).get("operationSetSha256") != operation_set_hash:
        raise ValueError("El OpenAPI filtrado declara otro conjunto de operaciones")
    ids = [operation["apimOperationId"] for operation in manifest["operations"]]
    if len(ids) != len(set(ids)):
        raise ValueError("Colisión de apimOperationId en el manifiesto")
    for operation in manifest["operations"]:
        if operation["apimOperationId"] != normalize_apim_operation_id(operation["operationId"]):
            raise ValueError(f"apimOperationId no corresponde a {operation['operationId']}")
        if operation.get("rateProfile") not in KNOWN_RATE_PROFILES:
            raise ValueError(f"rateProfile inválido en {operation['operationId']}")
        if operation.get("identityType") not in {"public", "human", "m2m", "human_or_m2m"}:
            raise ValueError(f"identityType inválido en {operation['operationId']}")
        if operation.get("secured") and not operation.get("securityAlternatives"):
            raise ValueError(f"Faltan securityAlternatives en {operation['operationId']}")
        # APIM-R4-01: comprobar correspondencia entre security del OpenAPI y securityAlternatives del manifiesto
        path_item = filtered.get("paths", {}).get(operation["path"], {})
        op_obj = path_item.get(operation["method"].lower(), {})
        declared_schemes = _extract_security_schemes(op_obj, filtered)
        manifest_schemes = sorted(operation.get("authSchemes", []))
        alt_schemes = sorted(alt["scheme"] for alt in operation.get("securityAlternatives", []))
        if declared_schemes != manifest_schemes or declared_schemes != alt_schemes:
            raise ValueError(
                f"Inconsistencia entre security del OpenAPI filtrado ({declared_schemes}) "
                f"y securityAlternatives del manifiesto ({alt_schemes}) en {operation['operationId']}"
            )
        if operation.get("g5OptIn"):
            scope = op_obj.get("x-required-scope")
            scopes = [scope] if isinstance(scope, str) else scope
            clients = op_obj.get("x-allowed-client-ids")
            audience = op_obj.get("x-service-audience")
            alternatives = operation.get("securityAlternatives", [])
            if (
                (manifest.get("g5Authorized") is not True and (
                    manifest.get("publicationMode") == "effective" or "gatewayParity" not in manifest
                ))
                or operation.get("secured") is not True
                or declared_schemes != ["serviceBearer"]
                or operation.get("identityType") != "m2m"
                or len(alternatives) != 1
                or not scopes
                or not clients
                or not audience
                or operation.get("scopes") != scopes
                or operation.get("allowedClients") != clients
                or operation.get("audience") != audience
                or operation.get("audienceRequired") is not True
                or alternatives[0].get("scopes") != scopes
                or alternatives[0].get("allowedClients") != clients
                or alternatives[0].get("audience") != audience
                or operation.get("rateProfile") != "g5_protected"
            ):
                raise ValueError(f"Seguridad contractual G5 inconsistente: {operation['operationId']}")


def filter_spec(
    source: dict,
    gateway_routes: list[dict],
    g5_routes: list[dict],
    enable_g5: bool,
    docs_sha: str,
    gateway_sha: str,
    *,
    g5_authorized: bool = False,
    security_profile: str = "UNSPECIFIED",
    enabled_providers: list[str] | None = None,
    authorized_public_allowlist: list[str] | None = None,
    public_provider_exceptions: list[str] | None = None,
    exposure_config: dict | None = None,
    effective_publish: bool = False,
    allow_human_only_when_m2m_pending: bool = False,
    require_gateway_parity: bool = False,
) -> tuple[dict, dict]:
    if security_profile == "PUBLIC_READ_ONLY":
        raise ValueError("PUBLIC_READ_ONLY retirado bajo política universal G7")
    if security_profile not in KNOWN_SECURITY_PROFILES:
        raise ValueError(f"securityProfile no reconocido: {security_profile!r}")
    if enable_g5 and not g5_authorized and (effective_publish or not require_gateway_parity):
        raise ValueError(
            "El flag --enable-g5 por sí solo no autoriza publicación operativa; se requiere --g5-authorized explícito"
        )
    paths = source.get("paths")
    if not isinstance(paths, dict):
        raise ValueError("OpenAPI no contiene paths")

    operation_index: dict[str, tuple[str, str, dict]] = {}
    private_ids: list[str] = []
    for path, path_item in paths.items():
        if not isinstance(path_item, dict):
            continue
        for method, operation in path_item.items():
            if method.lower() not in HTTP_METHODS or not isinstance(operation, dict):
                continue
            operation_id = operation.get("operationId")
            if not operation_id or operation_id in operation_index:
                raise ValueError(f"operationId ausente o duplicado: {operation_id}")
            operation_index[operation_id] = (path, method, operation)
            if operation.get("x-internal") is True:
                private_ids.append(operation_id)

    if len(private_ids) != 5:
        raise ValueError(f"Se esperaban cinco operaciones internas y hay {len(private_ids)}")
    gateway_ids = {route["operationId"] for route in gateway_routes}
    g5_ids = {route["operationId"] for route in g5_routes}
    if gateway_ids & set(private_ids) or g5_ids & set(private_ids):
        raise ValueError("Una ruta interna aparece en el registro público del Gateway")

    uncontracted = gateway_ids & LEGACY_UNCONTRACTED
    if require_gateway_parity:
        # Preserve historical artifact reproduction. The live audit uses the current contract.
        uncontracted -= operation_index.keys()
        combined_routes = gateway_routes + g5_routes
        if len({route["operationId"] for route in combined_routes}) != len(combined_routes):
            raise ValueError("operationId duplicado entre registros del Gateway")
        if len({(route["method"], route["path"]) for route in combined_routes}) != len(combined_routes):
            raise ValueError("Método/ruta duplicado entre registros del Gateway")
    candidate_ids = (gateway_ids - uncontracted) | (g5_ids if enable_g5 else set())
    route_index = {route["operationId"]: route for route in gateway_routes + g5_routes}
    missing = candidate_ids - operation_index.keys()
    if missing:
        raise ValueError(f"Rutas registradas sin operación OpenAPI: {sorted(missing)}")
    if gateway_ids & g5_ids:
        raise ValueError("Las rutas G5 deben ser exclusivas del registro opt-in")

    server_url = source.get("servers", [{}])[0].get("url", "")
    server_path = re.sub(r"https?://[^/]+", "", server_url).rstrip("/")
    for operation_id in gateway_ids | g5_ids:
        route = route_index[operation_id]
        operation = operation_index.get(operation_id)
        if operation is None:
            if operation_id in LEGACY_UNCONTRACTED:
                continue
            raise ValueError(f"operationId no documentado: {operation_id}")
        path, method, _ = operation
        expected_route = f"{server_path}{path}" if server_path else path
        if route["method"] != method.upper() or route["path"] != expected_route:
            raise ValueError(
                f"Método/ruta de Gateway no corresponde al OpenAPI para {operation_id}: "
                f"{route['method']} {route['path']} != {method.upper()} {expected_route}"
            )

    provider_set = set(enabled_providers or [])
    public_allowlist_set = set(authorized_public_allowlist or [])
    public_exception_set = set(public_provider_exceptions or [])

    candidate_operations: list[dict] = []
    excluded_operations: list[dict[str, str]] = [
        {"operationId": pid, "reason": "INTERNAL_EXCLUDED"} for pid in sorted(private_ids)
    ] + [
        {"operationId": lid, "reason": "LEGACY_PRICING_EXCLUDED"} for lid in sorted(uncontracted)
    ]

    route_parity_blockers: dict[str, list[str]] = {}
    g7_registration_annotations: list[str] = []
    for operation_id in sorted(candidate_ids):
        path, method, operation = operation_index[operation_id]
        meta, exclusion_reason = extract_operation_security_metadata(
            operation_id,
            method,
            path,
            operation,
            source,
            operation_id in g5_ids,
            service_name=route_index[operation_id].get("service"),
            gateway_role=route_index[operation_id].get("role"),
            enabled_providers=provider_set,
            authorized_public_allowlist=public_allowlist_set,
            public_provider_exceptions=public_exception_set,
            security_profile=security_profile,
            g5_authorized=g5_authorized,
            allow_human_only_when_m2m_pending=allow_human_only_when_m2m_pending,
        )
        if require_gateway_parity:
            gateway_security = route_index[operation_id]["gatewaySecurity"]
            differences = gateway_parity_differences(gateway_security, operation, meta)
            if operation_id in LEGACY_UNCONTRACTED and operation.get("x-status") == "provisional-internal":
                differences.append("PRICING_CONTRACT_APPROVAL_PENDING")
            if operation.get("x-scope-registration-status") == "pending-security-registration":
                g7_registration_annotations.append(operation_id)
            if differences:
                route_parity_blockers[operation_id] = differences
            meta["gatewaySecurity"] = gateway_security
            meta["contractStatus"] = operation.get("x-status")
            meta["parityDifferences"] = differences
        candidate_operations.append(meta)
        if exclusion_reason:
            excluded_operations.append({"operationId": operation_id, "reason": exclusion_reason})

    published_operations = [op for op in candidate_operations if op["environmentEnabled"]]
    published_ids = [op["operationId"] for op in published_operations]

    blocked_reasons: list[str] = []
    if security_profile == "UNSPECIFIED":
        blocked_reasons.append("NO_SECURITY_PROFILE")
    if not provider_set and not public_allowlist_set:
        blocked_reasons.append("NO_ENABLED_PROVIDERS_OR_ALLOWLIST")
    if not published_ids:
        blocked_reasons.append("NO_AUTHORIZED_OPERATIONS")

    if effective_publish and require_gateway_parity:
        omitted = (gateway_ids | (g5_ids if enable_g5 else set())) - set(published_ids)
        if omitted or route_parity_blockers:
            raise ValueError(
                "Publicación integral bloqueada: "
                f"operaciones omitidas={sorted(omitted)}; "
                f"discrepancias={json.dumps(route_parity_blockers, sort_keys=True)}"
            )

    if effective_publish and enable_g5 and not g5_ids.issubset(published_ids):
        raise ValueError(f"Publicación G5 incompleta: {sorted(g5_ids - set(published_ids))}")
    if effective_publish and (blocked_reasons or not published_ids):
        raise ValueError(
            f"Publicación efectiva bloqueada (fail-closed): {', '.join(blocked_reasons)}"
        )

    # APIM-R4-01: proyectar copia independiente y eliminar alternativa M2M excluida del OpenAPI efectivo
    emitted_operations = published_operations if effective_publish else candidate_operations
    selected_paths: dict[str, dict] = {}
    for op in emitted_operations:
        path, method, operation = operation_index[op["operationId"]]
        path_item = source["paths"][path]
        selected = selected_paths.setdefault(
            path,
            {key: copy.deepcopy(value) for key, value in path_item.items() if key not in HTTP_METHODS},
        )
        projected_op = copy.deepcopy(operation)
        if op.get("m2mAlternativeExcludedReason") == "PENDING_G7_ALLOWLIST":
            projected_op["security"] = [{"userBearer": []}]
            for m2m_ext in ("x-service-audience", "x-required-scope", "x-allowed-client-ids"):
                projected_op.pop(m2m_ext, None)
        selected[method] = projected_op

    filtered = dict(source)
    filtered["paths"] = selected_paths
    filtered["servers"] = [{"url": "/api/v1"}]
    filtered["x-apim-filter"] = {
        "docsSha": docs_sha,
        "gatewaySha": gateway_sha,
        "g5EnabledByDefault": False,
        "privateOperationCount": len(private_ids),
        "publicationMode": "effective" if effective_publish else "candidate",
    }
    operation_set_hash = canonical_sha256(operation_records(filtered))
    filtered["x-apim-filter"]["operationSetSha256"] = operation_set_hash
    manifest = {
        "docsSha": docs_sha,
        "gatewaySha": gateway_sha,
        "publicationMode": "effective" if effective_publish else "candidate",
        "securityProfile": security_profile,
        "enabledProviders": sorted(provider_set),
        "authorizedPublicAllowlist": sorted(public_allowlist_set),
        "g5Flag": bool(enable_g5),
        "g5Authorized": bool(g5_authorized),
        "g5EnabledByDefault": False,
        "exposureConfig": exposure_config or {"mode": "private-gateway-behind-apim", "approved": bool(effective_publish)},
        "contractInventory": {
            "totalOperations": len(operation_index),
            "internalExcludedIds": sorted(private_ids),
            "g5CandidateIds": sorted(g5_ids),
            "legacyPricingExcludedIds": sorted(uncontracted),
        },
        "gatewayStaticRegistry": {
            "baseOperationCount": len(gateway_ids),
            "g5OverlayCount": len(g5_ids),
        },
        "candidateCatalog": {
            "operationCount": len(candidate_operations),
            "pendingG7AllowlistIds": sorted(
                op["operationId"]
                for op in candidate_operations
                if op["clientAllowlistStatus"] == "PENDING_G7_ALLOWLIST"
            ),
        },
        "effectivePublication": {
            "authorized": bool(effective_publish and not blocked_reasons and published_ids),
            "status": "AUTHORIZED" if (effective_publish and not blocked_reasons and published_ids) else "BLOCKED_MISSING_ENV_CONFIG",
            "blockedReasons": blocked_reasons if not effective_publish else [],
            "publishedOperationIds": published_ids,
            "excludedOperations": sorted(excluded_operations, key=lambda x: (x["operationId"], x["reason"])),
        },
        "privateOperationIds": sorted(private_ids),
        "privateOperations": [
            {
                "operationId": operation_id,
                "path": operation_index[operation_id][0],
                "method": operation_index[operation_id][1].upper(),
            }
            for operation_id in sorted(private_ids)
        ],
        "excludedUncontractedLegacyOperationIds": sorted(uncontracted),
        "operations": emitted_operations,
        "operationSetSha256": operation_set_hash,
        "filteredOpenApiCanonicalSha256": canonical_sha256(filtered),
    }
    if require_gateway_parity:
        external_contract_ids = operation_index.keys() - set(private_ids)
        manifest["gatewayParity"] = {
            "discrepancies": route_parity_blockers,
            "g7RegistrationAnnotations": g7_registration_annotations,
            "contractOnlyOperationIds": sorted(external_contract_ids - gateway_ids - g5_ids),
            "g5DisabledOperationIds": sorted(g5_ids) if not enable_g5 else [],
        }
    validate_artifact_pair(filtered, manifest)
    return filtered, manifest


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--openapi", type=Path, required=True)
    registry_input = parser.add_mutually_exclusive_group(required=True)
    registry_input.add_argument("--gateway-routes", type=Path)
    registry_input.add_argument("--gateway-proxy", type=Path)
    parser.add_argument("--g5-routes", type=Path)
    parser.add_argument("--docs-sha", required=True)
    parser.add_argument("--gateway-sha", required=True)
    parser.add_argument("--enable-g5", action="store_true", help="Opt-in explícito, desactivado por defecto")
    parser.add_argument("--g5-authorized", action="store_true", help="Autorización operativa explícita para G5")
    parser.add_argument("--security-profile", default="UNSPECIFIED")
    parser.add_argument("--enabled-providers", nargs="*", default=[])
    parser.add_argument("--authorized-public-allowlist", nargs="*", default=[])
    parser.add_argument("--public-provider-exceptions", nargs="*", default=[])
    parser.add_argument("--allow-human-only-when-m2m-pending", action="store_true")
    parser.add_argument("--effective-publish", action="store_true", help="Exige publicación efectiva fail-closed")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--compact-output", type=Path, required=False)
    parser.add_argument("--manifest", type=Path, required=True)
    args = parser.parse_args()

    if args.gateway_proxy and args.g5_routes:
        parser.error("--gateway-proxy descubre el registro G5 directamente")
    if args.gateway_routes and not args.g5_routes:
        parser.error("--gateway-routes requiere --g5-routes")
    gateway_routes, g5_routes = (
        read_proxy_registries(args.gateway_proxy) if args.gateway_proxy
        else (read_registry(args.gateway_routes), read_registry(args.g5_routes))
    )
    source = yaml.safe_load(args.openapi.read_text(encoding="utf-8"))
    filtered, manifest = filter_spec(
        source,
        gateway_routes,
        g5_routes,
        args.enable_g5,
        args.docs_sha,
        args.gateway_sha,
        g5_authorized=args.g5_authorized,
        security_profile=args.security_profile,
        enabled_providers=args.enabled_providers,
        authorized_public_allowlist=args.authorized_public_allowlist,
        public_provider_exceptions=args.public_provider_exceptions,
        effective_publish=args.effective_publish,
        allow_human_only_when_m2m_pending=args.allow_human_only_when_m2m_pending,
        require_gateway_parity=args.gateway_proxy is not None,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.manifest.parent.mkdir(parents=True, exist_ok=True)
    output_text = json.dumps(filtered, indent=2) + "\n"
    args.output.write_text(output_text, encoding="utf-8")
    compact_path = args.compact_output or args.output.with_name(f"{args.output.stem}.compact.json")
    compact_text = json.dumps(filtered, ensure_ascii=False, separators=(",", ":"))
    if len(compact_text) > BICEP_LOAD_JSON_MAX_CHARS:
        raise ValueError(
            f"El OpenAPI compacto ({len(compact_text)} chars) excede el límite de Bicep loadJsonContent ({BICEP_LOAD_JSON_MAX_CHARS})"
        )
    compact_path.parent.mkdir(parents=True, exist_ok=True)
    compact_path.write_text(compact_text, encoding="utf-8")
    args.manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
