#!/usr/bin/env bash
set -Eeuo pipefail

[[ $# == 1 ]] || { echo 'uso: smoke-service.sh <servicio>' >&2; exit 2; }
service="$1"
service_key="${service^^}"
service_key="${service_key//-/_}"
liveness_status='ok'
case "$service" in
  api-gateway) readiness_path=''; readiness_status='' ;;
  bulk-svc) readiness_path='/health/readiness'; readiness_status='ready' ;;
  catalog-svc) readiness_path='/health/ready'; readiness_status='ready' ;;
  combos-svc) readiness_path='/health/ready'; readiness_status='ready' ;;
  inventory-svc) readiness_path='/health/readiness'; readiness_status='ready' ;;
  price-audit-svc|pricing-svc|promotions-svc|taxonomy-svc) readiness_path='/health/ready'; readiness_status='ready' ;;
  *) echo 'servicio fuera de la allowlist de nueve aplicaciones' >&2; exit 2 ;;
esac

base="${SMOKE_URL:-}"
if [[ -z "$base" ]]; then
  printf 'BLOQUEADO: falta AZURE_SMOKE_URL_%s; no se ejecutó smoke funcional.\n' "$service_key" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" >&2
  exit 1
fi
[[ "$base" =~ ^https://[^/]+/?$ ]] || { echo 'URL smoke debe ser HTTPS y no incluir una ruta.' >&2; exit 2; }
base="${base%/}"
if [[ "${H5_DEPLOY_DESTINATION:-}" == chile-shared ]]; then
  receipt="${SMOKE_RECEIPT:-}"
  [[ -n "$receipt" && -f "$receipt" ]] || { echo 'FALLO: falta recibo del servicio/run actual; no se ejecutó HTTP.' >&2; exit 1; }
  targets="$(dirname "$0")/deployment-targets.json"
  expected_id="$(jq -r --arg service "$service" --arg subscription "$(jq -r '.subscriptionId' "$targets")" --arg rg "$(jq -r '.destinations["chile-shared"].resourceGroup' "$targets")" '"/subscriptions/\($subscription)/resourceGroups/\($rg)/providers/Microsoft.App/containerApps/\($service)"' "$targets")"
  if [[ "${H5_GATEWAY_ROUTE_PROFILE:-standard}" == g5-labelled ]]; then
    [[ "$service" == api-gateway ]] || { echo 'FALLO: perfil etiquetado solo corresponde a api-gateway.' >&2; exit 1; }
    jq -e --arg service "$service" --arg run "${GITHUB_RUN_ID:-}" --arg id "$expected_id" --arg url "$base" '
      .destination == "chile-shared" and .github_environment == "azure-h5-chile" and .aca_environment == "env-g6-phase1-chile" and
      .service == $service and .workflow_run_id == $run and (.app_resource_id | ascii_downcase) == ($id | ascii_downcase) and .route_profile == "g5-labelled" and
      .route_mode == "revision_label" and .g5_label == "g5-h5" and .g5_label_url == $url and
      (.marketplace_revision | type == "string" and length > 0) and .marketplace_traffic_weight == 100 and
      (.target | test("^ghcr\\.io/taller-sw-web/g6-productos-ofertas-backend/api-gateway@sha256:[0-9a-f]{64}$")) and
      .digest_candidate == (.target | split("@")[1]) and .served_digest == .digest_candidate and
      (.served_revision | type == "string" and length > 0)
    ' "$receipt" >/dev/null || { echo 'FALLO: recibo del label G5, URL, digest o tráfico Marketplace inconsistente; no se ejecutó HTTP.' >&2; exit 1; }
  else
    jq -e --arg service "$service" --arg run "${GITHUB_RUN_ID:-}" --arg id "$expected_id" --arg url "$base" '
      .destination == "chile-shared" and .github_environment == "azure-h5-chile" and .aca_environment == "env-g6-phase1-chile" and
      .service == $service and .workflow_run_id == $run and (.app_resource_id | ascii_downcase) == ($id | ascii_downcase) and .origin_https == $url and
      (.target | test("^ghcr\\.io/taller-sw-web/g6-productos-ofertas-backend/" + $service + "@sha256:[0-9a-f]{64}$")) and
      .digest_candidate == (.target | split("@")[1]) and .served_digest == .digest_candidate and
      (.served_revision | type == "string" and length > 0) and .traffic_weight == 100 and
      ((.served_health // "Healthy") == "Healthy") and
      ((.preserved_labels // []) | type == "array" and all(.[]; (.weight // 0) == 0 and ((.label // "") | length > 0) and ((.revisionName // "") | length > 0)))
    ' "$receipt" >/dev/null || { echo 'FALLO: recibo/destino/Environment/servicio/recurso/digest/origen/tráfico inconsistente; no se ejecutó HTTP.' >&2; exit 1; }
    if [[ "$service" == api-gateway && "$(jq -r '.modalidad_b // false' "$receipt")" == true ]]; then
      echo 'FALLO: APIM fue retirado; el recibo de api-gateway no debe exigir Modalidad B en chile-shared.' >&2
      exit 1
    fi
  fi
  [[ -n "$expected_id" && "$H5_DEPLOY_ENVIRONMENT" == azure-h5-chile ]] || { echo 'FALLO: Environment Chile no corresponde al smoke.' >&2; exit 1; }
fi
[[ -n "${SMOKE_PROTECTED_PATH:-}" ]] || {
  printf 'BLOQUEADO: falta AZURE_SMOKE_PROTECTED_%s; no se probó el rechazo sin credenciales.\n' "$service_key" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" >&2
  exit 1
}
[[ "$SMOKE_PROTECTED_PATH" == /* && "$SMOKE_PROTECTED_PATH" != *'?'* ]] || { echo 'La ruta protegida debe ser una ruta absoluta sin query.' >&2; exit 2; }
protected_method="${SMOKE_PROTECTED_METHOD:-GET}"
case "$protected_method" in
  GET) ;;
  POST)
    [[ "$service" == promotions-svc && "$SMOKE_PROTECTED_PATH" == '/api/v1/promociones/evaluar' ]] || {
      echo 'POST protegido solo está permitido para Promotions evaluarPromociones.' >&2
      exit 2
    }
    ;;
  *) echo 'Método protegido no admitido; use GET o POST.' >&2; exit 2 ;;
esac
readonly max_attempts="${SMOKE_MAX_ATTEMPTS:-6}"
readonly request_timeout="${SMOKE_REQUEST_TIMEOUT:-20}"
readonly retry_delay="${SMOKE_RETRY_DELAY_SECONDS:-5}"

request_2xx() {
  local target_base="$1" path="$2" expected_status="$3" body status attempt
  for ((attempt=1; attempt<=max_attempts; attempt++)); do
    body="$(mktemp)"
    status="$(curl --silent --show-error --max-time "$request_timeout" --output "$body" --write-out '%{http_code}' "${target_base}${path}" 2>/dev/null || true)"
    if [[ "$status" =~ ^2[0-9][0-9]$ ]] &&
       jq -es --arg service "$service" --arg expected_status "$expected_status" \
         'length == 1 and (.[0] | type == "object" and .service == $service and .status == $expected_status)' "$body" >/dev/null 2>&1; then
      printf 'PASS %s HTTP %s intento %s/%s\n' "$path" "$status" "$attempt" "$max_attempts"
      rm -f "$body"
      return 0
    fi
    printf 'Reintento %s/%s HTTP %s en %s\n' "$attempt" "$max_attempts" "${status:-sin-respuesta}" "$path" >&2
    rm -f "$body"
    (( attempt == max_attempts )) || sleep "$retry_delay"
  done
  return 1
}

request_2xx "$base" '/health' "$liveness_status" || { echo "FALLO de liveness: $service" >&2; exit 1; }
if [[ -n "$readiness_path" ]]; then
  request_2xx "$base" "$readiness_path" "$readiness_status" || { echo "FALLO de readiness: $service" >&2; exit 1; }
else
  echo "Nota: $service no tiene ruta HTTP readiness en este contrato; /health acredita solo liveness y la ruta protegida es obligatoria."
fi

protected_headers="$(mktemp)"
protected_cid='11111111-1111-4111-8111-111111111111'
if [[ -r /proc/sys/kernel/random/uuid ]]; then protected_cid="$(cat /proc/sys/kernel/random/uuid)"; fi
protected_curl_args=(--silent --show-error --max-time "$request_timeout" --dump-header "$protected_headers" --output /dev/null --write-out '%{http_code}')
if [[ "$service" == api-gateway ]]; then
  protected_curl_args+=(--header "X-Correlation-Id: ${protected_cid}")
fi
if [[ "$protected_method" == POST ]]; then
  protected_curl_args+=(--request POST --header 'Content-Type: application/json' --data '{}')
fi
status="$(curl "${protected_curl_args[@]}" "${base}${SMOKE_PROTECTED_PATH}" 2>/dev/null || true)"
protected_cid_echo="$(tr -d '\r' < "$protected_headers" | awk -F': ' 'tolower($1)=="x-correlation-id"{print $2; exit}')"
rm -f "$protected_headers"
if [[ "$protected_method" == POST ]]; then
  [[ "$status" == 401 ]] || {
    printf 'FALLO: la ruta protegida %s respondió %s sin credenciales; POST anónimo requiere HTTP 401.\n' "$SMOKE_PROTECTED_PATH" "${status:-sin-respuesta}" >&2
    exit 1
  }
else
  [[ "$status" == 401 || "$status" == 403 ]] || {
  printf 'FALLO: la ruta protegida %s respondió %s sin credenciales.\n' "$SMOKE_PROTECTED_PATH" "${status:-sin-respuesta}" >&2
  exit 1
  }
fi
if [[ "$service" == api-gateway ]] && [[ "${protected_cid_echo,,}" != "${protected_cid,,}" ]]; then
  printf 'FALLO de correlación en %s%s: HTTP %s cid_echo=%s (esperado x-correlation-id=%s).\n' \
    "$base" "$SMOKE_PROTECTED_PATH" "${status:-sin-respuesta}" "${protected_cid_echo:-ausente}" "$protected_cid" >&2
  exit 1
fi
printf 'PASS ruta protegida sin credenciales: HTTP %s %s\n' "$status" "$SMOKE_PROTECTED_PATH"

{
  printf "Infraestructura HTTP verificada para \`%s\`: liveness 200." "$service"
  [[ -z "$readiness_path" ]] || printf " Readiness \`%s\` 2xx." "$readiness_path"
  if [[ "$protected_method" == POST ]]; then
    printf ' La ruta protegida respondió 401 al POST anónimo.'
  else
    printf ' La ruta protegida respondió 401/403 sin credenciales.'
  fi
  printf '\n'
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
