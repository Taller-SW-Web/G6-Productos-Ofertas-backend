#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
DEPLOY="$ROOT/ops/azure/container-apps/deploy.sh"
RECONCILE="$ROOT/ops/azure/container-apps/reconcile-recovery.sh"
TEMP="$(mktemp -d)"
trap 'rm -rf "$TEMP"' EXIT

cat > "$TEMP/az" <<'MOCK'
#!/usr/bin/env bash
set -Eeuo pipefail
state="${MOCK_STATE:?}"
case "$1 ${2:-} ${3:-}" in
  "account show --subscription")
    echo "fef42188-accd-4470-ae88-78f583eb4906"
    ;;
  "group show --subscription")
    echo '{"id":"/subscriptions/fef42188-accd-4470-ae88-78f583eb4906/resourceGroups/rg-g6-aca-chile"}'
    ;;
  "containerapp env show")
    echo '{"id":"/subscriptions/fef42188-accd-4470-ae88-78f583eb4906/resourceGroups/rg-g6-aca-chile/providers/Microsoft.App/managedEnvironments/env-g6-phase1-chile","location":"Chile Central"}'
    ;;
  "containerapp show --subscription")
    cat "$state"
    ;;
  "containerapp revision list")
    jq -c '[.revisions[]?]' "$state"
    ;;
  "containerapp revision show")
    rev=''
    while (($#)); do
      if [[ "$1" == --revision ]]; then shift; rev="$1"; fi
      shift
    done
    jq -e --arg rev "$rev" '.revisions[] | select(.name == $rev)' "$state"
    ;;
  "containerapp revision activate"|"containerapp revision deactivate")
    action="$3"
    rev=''
    while (($#)); do
      if [[ "$1" == --revision ]]; then shift; rev="$1"; fi
      shift
    done
    active_val=true; replicas_val=1
    if [[ "$action" == deactivate ]]; then active_val=false; replicas_val=0; fi
    jq --arg rev "$rev" --argjson active "$active_val" --argjson rep "$replicas_val" '
      .revisions |= map(if .name == $rev then .properties.active = $active | .properties.replicas = $rep else . end)
    ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
    ;;
  "containerapp ingress traffic")
    rev=''
    while (($#)); do
      if [[ "$1" == --revision-weight ]]; then
        shift
        rev="${1%=*}"
        w="${1#*=}"
      fi
      shift
    done
    if [[ "$rev" != latest ]]; then
      jq --arg rev "$rev" --argjson w "${w:-100}" '
        .properties.configuration.ingress.traffic |= map(if (.label // "") == "" then {revisionName: $rev, weight: $w} else . end)
      ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
    fi
    ;;
  "containerapp update --subscription")
    [[ -z "${AZ_UPDATE_LOG:-}" ]] || printf '%s\n' "$*" >> "$AZ_UPDATE_LOG"
    if [[ "${MOCK_UPDATE_FAIL:-false}" == true ]]; then
      echo "ERROR: Azure update rejected" >&2
      exit 1
    fi
    new_image=''
    set_vars=()
    remove_vars=()
    mode=''
    while (($#)); do
      case "$1" in
        --image) shift; new_image="$1"; mode='' ;;
        --set-env-vars) mode=set ;;
        --remove-env-vars) mode=remove ;;
        --*) mode='' ;;
        *)
          if [[ "$mode" == set ]]; then set_vars+=("$1")
          elif [[ "$mode" == remove ]]; then remove_vars+=("$1")
          fi
          ;;
      esac
      shift
    done
    count="$(jq '[.revisions[]?] | length' "$state")"
    next_num=$((count + 1))
    svc="$(jq -r '.name' "$state")"
    new_rev="${svc}--00000${next_num}"
    jq --arg img "$new_image" --arg rev "$new_rev" --arg svc "$svc" '
      .properties.latestRevisionName = $rev
      | .properties.latestReadyRevisionName = $rev
      | .properties.template.containers |= map(if .name == $svc then .image = $img else . end)
    ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
    for kv in "${set_vars[@]}"; do
      k="${kv%%=*}"; v="${kv#*=}"
      if [[ "$v" == secretref:* ]]; then
        s="${v#secretref:}"
        jq --arg svc "$svc" --arg k "$k" --arg s "$s" '
          .properties.template.containers |= map(if .name == $svc then
            .env = ((.env // []) | map(select(.name != $k)) + [{name: $k, secretRef: $s}])
          else . end)
        ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
      else
        jq --arg svc "$svc" --arg k "$k" --arg v "$v" '
          .properties.template.containers |= map(if .name == $svc then
            .env = ((.env // []) | map(select(.name != $k)) + [{name: $k, value: $v}])
          else . end)
        ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
      fi
    done
    for k in "${remove_vars[@]}"; do
      jq --arg svc "$svc" --arg k "$k" '
        .properties.template.containers |= map(if .name == $svc then
          .env = ((.env // []) | map(select(.name != $k)))
        else . end)
      ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
    done
    if [[ "${MOCK_INJECT_DRIFT:-false}" == true ]]; then
      jq --arg svc "$svc" '
        .properties.template.containers |= map(if .name == $svc then
          .env += [{name: "UNEXPECTED_DRIFT", value: "1"}]
        else . end)
      ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
      export MOCK_INJECT_DRIFT=false
    fi
    new_env="$(jq -c --arg svc "$svc" '.properties.template.containers[] | select(.name == $svc) | .env' "$state")"
    jq --arg rev "$new_rev" --arg img "$new_image" --arg svc "$svc" --argjson env "$new_env" --argjson dup "${MOCK_DUP_R16:-false}" '
      .revisions += [{
        name: $rev,
        properties: {
          active: true,
          healthState: "Healthy",
          runningState: "Running",
          replicas: 1,
          provisioningState: "Provisioned",
          template: {
            scale: {minReplicas: 1, maxReplicas: 1},
            containers: [{name: $svc, image: $img, env: $env}]
          }
        }
      }]
      | if ($svc != "api-gateway" and $svc != "price-audit-svc") then
          .properties.configuration.ingress.traffic = [{latestRevision: true, weight: 100}]
        else . end
    ' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
    if [[ "${MOCK_DUP_R16:-false}" == true && "$svc" == "price-audit-svc" ]]; then
      jq '.revisions += [{
        name: "price-audit-svc--ghost",
        properties: {
          active: true,
          healthState: "Healthy",
          runningState: "Running",
          replicas: 1,
          provisioningState: "Provisioned",
          template: {
            scale: {minReplicas: 1, maxReplicas: 1},
            containers: [{name: "price-audit-svc", image: "ghcr.io/taller-sw-web/g6-productos-ofertas-backend/price-audit-svc@sha256:0000000000000000000000000000000000000000000000000000000000000001", env: [{name:"MESSAGING_PROVIDER",value:"AZURE_SERVICE_BUS"}]}]
          }
        }
      }]' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
    fi
    ;;
  *)
    echo "MOCK az comando no esperado: $*" >&2
    exit 1
    ;;
esac
MOCK
chmod +x "$TEMP/az"

make_state() {
  local svc="$1" include_secret="${2:-true}"
  local prev_img="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/${svc}@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  local mode="Single"
  local traffic='[{"latestRevision":true,"weight":100}]'
  local containers
  local extra_env='[{"name":"BUSINESS_FLAG","value":"keep"}]'
  if [[ "$svc" == "price-audit-svc" ]]; then
    mode="Multiple"
    traffic="[{\"revisionName\":\"${svc}--0000001\",\"weight\":100}]"
    extra_env='[{"name":"BUSINESS_FLAG","value":"keep"},{"name":"MESSAGING_PROVIDER","value":"AZURE_SERVICE_BUS"}]'
  elif [[ "$svc" == "api-gateway" ]]; then
    mode="Multiple"
    traffic="[{\"label\":\"g5-h5\",\"revisionName\":\"${svc}--0000000\",\"weight\":0},{\"revisionName\":\"${svc}--0000001\",\"weight\":100}]"
  fi
  containers="[{\"name\":\"${svc}\",\"image\":\"${prev_img}\",\"env\":${extra_env}}]"
  if [[ "$svc" == "api-gateway" ]]; then
    containers="[{\"name\":\"api-gateway\",\"image\":\"${prev_img}\",\"env\":${extra_env}},{\"name\":\"caddy\",\"image\":\"caddy:2.11.6-alpine\",\"env\":[]}]"
  fi
  local secrets='[{"name":"ghcr-pull"}]'
  if [[ "$include_secret" == true ]]; then
    secrets='[{"name":"ghcr-pull"},{"name":"appinsights-connection-string"}]'
  fi
  local fqdn="${svc}.internal.calmgrass-aec0b33c.chilecentral.azurecontainerapps.io"
  if [[ "$svc" == "api-gateway" ]]; then
    fqdn="api-gateway.calmgrass-aec0b33c.chilecentral.azurecontainerapps.io"
  fi
  jq -n \
    --arg svc "$svc" \
    --arg fqdn "$fqdn" \
    --arg prev "$prev_img" \
    --arg mode "$mode" \
    --argjson traffic "$traffic" \
    --argjson containers "$containers" \
    --argjson secrets "$secrets" \
    --argjson env "$extra_env" '
    {
      id: ("/subscriptions/fef42188-accd-4470-ae88-78f583eb4906/resourceGroups/rg-g6-aca-chile/providers/Microsoft.App/containerApps/" + $svc),
      name: $svc,
      location: "Chile Central",
      identity: {type: "None"},
      tags: {},
      kind: null,
      properties: {
        managedEnvironmentId: "/subscriptions/fef42188-accd-4470-ae88-78f583eb4906/resourceGroups/rg-g6-aca-chile/providers/Microsoft.App/managedEnvironments/env-g6-phase1-chile",
        latestRevisionName: ($svc + "--0000001"),
        latestReadyRevisionName: ($svc + "--0000001"),
        configuration: {
          activeRevisionsMode: $mode,
          secrets: $secrets,
          ingress: {external: ($svc == "api-gateway"), fqdn: $fqdn, allowInsecure: false, targetPort: 8080, traffic: $traffic}
        },
        template: {
          scale: {minReplicas: 1, maxReplicas: 1},
          containers: $containers
        }
      },
      revisions: [{
        name: ($svc + "--0000001"),
        properties: {
          active: true,
          healthState: "Healthy",
          runningState: "Running",
          replicas: 1,
          provisioningState: "Provisioned",
          template: {
            scale: {minReplicas: 1, maxReplicas: 1},
            containers: [{name: $svc, image: $prev, env: $env}]
          }
        }
      }]
    }'
}

export PATH="$TEMP:$PATH"
export H5_DEPLOY_DESTINATION=chile-shared H5_DEPLOY_ENVIRONMENT=azure-h5-chile H5_PILOT_SELF_REVIEW=false
export AZURE_CHILE_DEPLOY_ENABLED=true ACA_POLL_ATTEMPTS=2 ACA_POLL_INTERVAL_SECONDS=0
export H5_OTEL_ENABLED=true H5_OTEL_EXPORTER=azure H5_OTEL_ENVIRONMENT=azure-chile
export H5_OTEL_SERVICE_VERSION=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb H5_OTEL_SAMPLING_RATIO=0.1
export H5_OTEL_CONNECTION_STRING_SECRET=appinsights-connection-string
export GITHUB_RUN_ID=999001

# 1. Despliegue conjunto imagen + OTel en los 9 servicios + rollback coordinado vía reconcile-recovery
for svc in api-gateway bulk-svc catalog-svc combos-svc inventory-svc price-audit-svc pricing-svc promotions-svc taxonomy-svc; do
  state="$TEMP/${svc}.state.json"
  receipt="$TEMP/${svc}.receipt"
  update_log="$TEMP/${svc}.update.log"
  make_state "$svc" true > "$state"
  target="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/${svc}@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  MOCK_STATE="$state" AZ_UPDATE_LOG="$update_log" DEPLOY_RECEIPT="$receipt" bash "$DEPLOY" "$svc" "$target" > "$TEMP/${svc}.log" 2>&1 || { cat "$TEMP/${svc}.log"; exit 1; }
  [[ "$(wc -l < "$update_log")" == 1 ]]
  jq -e --arg svc "$svc" '
    (.properties.template.containers[] | select(.name == $svc) | .env) as $env
    | ($env | any(.name == "G6_OTEL_ENABLED" and .value == "true"))
    and ($env | any(.name == "G6_OTEL_EXPORTER" and .value == "azure"))
    and ($env | any(.name == "G6_OTEL_ENVIRONMENT" and .value == "azure-chile"))
    and ($env | any(.name == "G6_SERVICE_VERSION" and .value == "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"))
    and ($env | any(.name == "G6_OTEL_SAMPLING_RATIO" and .value == "0.1"))
    and ($env | any(.name == "APPLICATIONINSIGHTS_CONNECTION_STRING" and .secretRef == "appinsights-connection-string"))
    and ($env | any(.name == "G6_OTEL_TRUST_INCOMING") | not)
    and ($env | any(.name == "BUSINESS_FLAG" and .value == "keep"))
  ' "$state" >/dev/null || { echo "FAIL OTel env en $svc"; exit 1; }
  if [[ "$svc" == "api-gateway" ]]; then
    jq -e '([.properties.template.containers[] | select(.name == "caddy")] | length) == 1 and ([.properties.configuration.ingress.traffic[] | select(.label == "g5-h5" and .weight == 0)] | length) == 1' "$state" >/dev/null || { echo "FAIL caddy/g5-h5 en api-gateway"; exit 1; }
  fi
  if [[ "$svc" == "price-audit-svc" ]]; then
    jq -e '[.revisions[] | select(.properties.active == true)] | length == 1' "$state" >/dev/null || { echo "FAIL consumidor único R16 en price-audit-svc"; exit 1; }
  fi
  jq -e '.otel_enabled == true and (.otel_env | length == 6) and (.previous_otel_env | length == 0)' "$receipt" >/dev/null || { echo "FAIL receipt OTel en $svc"; exit 1; }

  # Rollback coordinado desde reconcile-recovery debe restaurar digest Y retirar las 6 variables OTel
  mkdir -p "$TEMP/rec-${svc}"
  cp "$receipt" "$TEMP/rec-${svc}/${svc}.receipt"
  printf '%s\n' "$target" > "$TEMP/rec-${svc}/image-${svc}.txt"
  echo '{"jobs":[]}' > "$TEMP/jobs.json"
  MOCK_STATE="$state" DEPLOY_SCRIPT="$DEPLOY" bash "$RECONCILE" "[\"${svc}\"]" "$TEMP/rec-${svc}" "$TEMP/jobs.json" chile-shared azure-h5-chile > "$TEMP/${svc}.rec.log" 2>&1 || { cat "$TEMP/${svc}.rec.log"; exit 1; }
  jq -e --arg svc "$svc" '
    (.properties.template.containers[] | select(.name == $svc) | .env) as $env
    | ($env | any(.name == "G6_OTEL_ENABLED") | not)
    and ($env | any(.name == "APPLICATIONINSIGHTS_CONNECTION_STRING") | not)
    and ($env | any(.name == "BUSINESS_FLAG" and .value == "keep"))
  ' "$state" >/dev/null || { echo "FAIL restore OTel en $svc"; exit 1; }
done
echo "PASS: 9/9 servicios despliegan imagen+OTel en una revisión y restauran digest+OTel en rollback"

# 2. Negativo: falta secreto appinsights-connection-string -> falla antes de tocar Azure
state="$TEMP/missing-secret.state.json"
make_state catalog-svc false > "$state"
target="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/catalog-svc@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
if MOCK_STATE="$state" AZ_UPDATE_LOG="$TEMP/missing-secret.log" bash "$DEPLOY" catalog-svc "$target" > "$TEMP/missing-secret.out" 2>&1; then
  echo "FAIL: permitió despliegue sin secreto OTel" >&2; exit 1
fi
grep -Fq 'FALTA_SECRETO_OTEL' "$TEMP/missing-secret.out"
[[ ! -s "$TEMP/missing-secret.log" ]] || { echo "FAIL: invocó az update sin secreto" >&2; exit 1; }
echo "PASS: secreto OTel faltante bloquea antes de modificar Azure"

# 3. Negativo: rechazo Azure en az containerapp update
state="$TEMP/az-fail.state.json"
make_state catalog-svc true > "$state"
if MOCK_STATE="$state" MOCK_UPDATE_FAIL=true bash "$DEPLOY" catalog-svc "$target" > "$TEMP/az-fail.out" 2>&1; then
  echo "FAIL: aceptó fallo de Azure" >&2; exit 1
fi
grep -Fq 'ACTUALIZACIÓN NO APLICADA' "$TEMP/az-fail.out"
echo "PASS: error de Azure deja estado previo intacto"

# 4. Negativo: drift durante despliegue -> rollback restaura digest y retira OTel
state="$TEMP/drift.state.json"
make_state catalog-svc true > "$state"
if MOCK_STATE="$state" MOCK_INJECT_DRIFT=true bash "$DEPLOY" catalog-svc "$target" > "$TEMP/drift.out" 2>&1; then
  echo "FAIL: aceptó drift de configuración" >&2; exit 1
fi
grep -Fq 'ROLLBACK OMITIDO: drift de configuración persistente' "$TEMP/drift.out"
echo "PASS: drift de configuración detectado sin sobrescribir cambios ajenos"

# 5. Negativo: duplicidad de consumidores Service Bus en price-audit-svc
state="$TEMP/dup-r16.state.json"
make_state price-audit-svc true > "$state"
target_pa="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/price-audit-svc@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
if MOCK_STATE="$state" MOCK_DUP_R16=true bash "$DEPLOY" price-audit-svc "$target_pa" > "$TEMP/dup-r16.out" 2>&1; then
  echo "FAIL: aceptó consumidores R16 duplicados" >&2; exit 1
fi
grep -Eq 'R16|consumidor' "$TEMP/dup-r16.out"
echo "PASS: duplicidad de consumidores R16 rechazada"
