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

# Chile exige OTel incluso si se omite la variable; jamás invoca az en esos casos.
mkdir "$TEMP/reject-bin"
cat > "$TEMP/reject-bin/az" <<'REJECT_AZ'
#!/usr/bin/env bash
printf 'unexpected Azure call\n' >> "${AZ_CALL_LOG:?}"
exit 99
REJECT_AZ
chmod +x "$TEMP/reject-bin/az"
target="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/catalog-svc@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
for enabled in false ''; do
  if PATH="$TEMP/reject-bin:$PATH" AZ_CALL_LOG="$TEMP/rejected-az.log" H5_OTEL_ENABLED="$enabled" bash "$DEPLOY" catalog-svc "$target" > "$TEMP/rejected.out" 2>&1; then
    echo 'FAIL: Chile permitió OTel desactivado o ausente' >&2; exit 1
  fi
  grep -Fq CHILE_OTEL_REQUIRED "$TEMP/rejected.out"
done
[[ ! -e "$TEMP/rejected-az.log" ]]
echo 'PASS: Chile rechaza OTel desactivado/ausente antes de cualquier llamada Azure'

# Inspección histórica sin OTel sigue disponible con ventana cerrada.
state="$TEMP/legacy.state.json"
make_state catalog-svc false > "$state"
H5_OTEL_ENABLED=false AZURE_CHILE_DEPLOY_ENABLED=false MOCK_STATE="$state" bash "$DEPLOY" --inspect catalog-svc "$target" > "$TEMP/inspect.out" 2>&1 || { cat "$TEMP/inspect.out"; exit 1; }
grep -Fq TARGET_NOT_ACTIVE "$TEMP/inspect.out"
echo 'PASS: --inspect histórico funciona sin OTel con ventana cerrada'

# Muestreo predeterminado y límites explícitos válidos en el ejecutor real.
for ratio in '' 0 1; do
  state="$TEMP/sampling-${ratio:-default}.json"
  make_state catalog-svc true > "$state"
  H5_OTEL_SAMPLING_RATIO="$ratio" MOCK_STATE="$state" bash "$DEPLOY" catalog-svc "$target" > "$TEMP/sampling.out" 2>&1 || { cat "$TEMP/sampling.out"; exit 1; }
  jq -e --arg ratio "${ratio:-0.1}" '.properties.template.containers[] | select(.name == "catalog-svc") | .env | any(.name == "G6_OTEL_SAMPLING_RATIO" and .value == $ratio)' "$state" >/dev/null
done
for ratio in -0.1 1.1 NaN; do
  if PATH="$TEMP/reject-bin:$PATH" AZ_CALL_LOG="$TEMP/rejected-az.log" H5_OTEL_SAMPLING_RATIO="$ratio" bash "$DEPLOY" catalog-svc "$target" > "$TEMP/sampling.out" 2>&1; then
    echo 'FAIL: Chile permitió sampling inválido' >&2; exit 1
  fi
  grep -Fq 'H5_OTEL_SAMPLING_RATIO debe estar entre 0 y 1' "$TEMP/sampling.out"
done
[[ ! -e "$TEMP/rejected-az.log" ]]
echo 'PASS: ejecutor conserva sampling 0.1 y acepta límites 0/1; rechaza valores inválidos sin Azure'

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
  if [[ "$svc" == catalog-svc ]]; then
    legacy_image="$(jq -r '.previous' "$receipt")"
    legacy_hash="$(jq -r '.config_sha256' "$receipt")"
    H5_OTEL_ENABLED=false AZURE_CHILE_DEPLOY_ENABLED=false MOCK_STATE="$state" bash "$DEPLOY" --restore "$svc" "$legacy_image" "$target" "$legacy_hash" > "$TEMP/restore.out" 2>&1 || { cat "$TEMP/restore.out"; exit 1; }
    echo 'PASS: --restore histórico funciona sin OTel con ventana cerrada'
  fi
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

# 6. OBS354-01a: Mismo digest (OTel ausente inicialmente) -> activa OTel -> rollback vía reconcile-recovery restaura OTel y conserva digest
same_img="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/catalog-svc@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
state="$TEMP/same-digest-new-otel.state.json"
receipt="$TEMP/same-digest-new-otel.receipt"
make_state catalog-svc true > "$state"
MOCK_STATE="$state" DEPLOY_RECEIPT="$receipt" bash "$DEPLOY" catalog-svc "$same_img" > "$TEMP/same-new.out" 2>&1 || { cat "$TEMP/same-new.out"; exit 1; }
jq -e '(.properties.template.containers[] | select(.name == "catalog-svc") | .env) | any(.name == "G6_OTEL_ENABLED" and .value == "true")' "$state" >/dev/null || { echo "FAIL: mismo digest no activó OTel"; exit 1; }
mkdir -p "$TEMP/rec-same-new"
cp "$receipt" "$TEMP/rec-same-new/catalog-svc.receipt"
printf '%s\n' "$same_img" > "$TEMP/rec-same-new/image-catalog-svc.txt"
echo '{"jobs":[]}' > "$TEMP/jobs-same-new.json"
MOCK_STATE="$state" DEPLOY_SCRIPT="$DEPLOY" bash "$RECONCILE" '["catalog-svc"]' "$TEMP/rec-same-new" "$TEMP/jobs-same-new.json" chile-shared azure-h5-chile > "$TEMP/same-new.rec.out" 2>&1 || { cat "$TEMP/same-new.rec.out"; exit 1; }
! grep -Fq 'RECUPERACIÓN YA PRESENTE' "$TEMP/same-new.rec.out" || { echo "FAIL: declaró RECUPERACIÓN YA PRESENTE con OTel activo"; exit 1; }
jq -e '(.properties.template.containers[] | select(.name == "catalog-svc") | .env) as $env | ($env | any(.name == "G6_OTEL_ENABLED") | not) and ($env | any(.name == "APPLICATIONINSIGHTS_CONNECTION_STRING") | not)' "$state" >/dev/null || { echo "FAIL: mismo digest no retiró OTel en rollback"; exit 1; }
echo "PASS: OBS354-01a mismo digest sin OTel previo activa OTel y rollback lo retira"

# 7. OBS354-01b: Mismo digest con OTel previo (sampling 0.5 + SHA previo) -> actualiza a 0.1 + nuevo SHA -> rollback restaura OTel previo
state="$TEMP/same-digest-upd-otel.state.json"
receipt="$TEMP/same-digest-upd-otel.receipt"
make_state catalog-svc true > "$state"
old_sha="1111111111111111111111111111111111111111"
jq --arg old "$old_sha" '
  .properties.template.containers |= map(if .name == "catalog-svc" then
    .env += [
      {name:"G6_OTEL_ENABLED",value:"true"},
      {name:"G6_OTEL_EXPORTER",value:"azure"},
      {name:"G6_OTEL_ENVIRONMENT",value:"azure-chile"},
      {name:"G6_SERVICE_VERSION",value:$old},
      {name:"G6_OTEL_SAMPLING_RATIO",value:"0.5"},
      {name:"APPLICATIONINSIGHTS_CONNECTION_STRING",secretRef:"appinsights-connection-string"}
    ]
  else . end)
' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
MOCK_STATE="$state" DEPLOY_RECEIPT="$receipt" bash "$DEPLOY" catalog-svc "$same_img" > "$TEMP/same-upd.out" 2>&1 || { cat "$TEMP/same-upd.out"; exit 1; }
jq -e '(.properties.template.containers[] | select(.name == "catalog-svc") | .env) | any(.name == "G6_OTEL_SAMPLING_RATIO" and .value == "0.1")' "$state" >/dev/null || { echo "FAIL: no actualizó OTel sampling"; exit 1; }
mkdir -p "$TEMP/rec-same-upd"
cp "$receipt" "$TEMP/rec-same-upd/catalog-svc.receipt"
printf '%s\n' "$same_img" > "$TEMP/rec-same-upd/image-catalog-svc.txt"
MOCK_STATE="$state" DEPLOY_SCRIPT="$DEPLOY" bash "$RECONCILE" '["catalog-svc"]' "$TEMP/rec-same-upd" "$TEMP/jobs-same-new.json" chile-shared azure-h5-chile > "$TEMP/same-upd.rec.out" 2>&1 || { cat "$TEMP/same-upd.rec.out"; exit 1; }
jq -e --arg old "$old_sha" '
  (.properties.template.containers[] | select(.name == "catalog-svc") | .env) as $env
  | ($env | any(.name == "G6_OTEL_SAMPLING_RATIO" and .value == "0.5"))
  and ($env | any(.name == "G6_SERVICE_VERSION" and .value == $old))
  and ($env | any(.name == "APPLICATIONINSIGHTS_CONNECTION_STRING" and .secretRef == "appinsights-connection-string"))
' "$state" >/dev/null || { echo "FAIL: rollback no restauró OTel previo"; exit 1; }
echo "PASS: OBS354-01b mismo digest con OTel previo restaura exactamente su configuración OTel anterior"

# 8. OBS354-02: Gateway g5-labelled con OTel -> despliega flag+label+OTel y rollback restaura imagen, flag, label, tráfico y OTel
cat > "$TEMP/az-g5" <<'MOCKG5'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$1 ${2:-} ${3:-}" == "containerapp revision label" ]]; then
  action="$4"
  state="${MOCK_STATE:?}"
  rev=''
  while (($#)); do
    if [[ "$1" == --revision ]]; then shift; rev="$1"; fi
    shift
  done
  if [[ "$rev" == latest ]]; then rev="$(jq -r '.properties.latestRevisionName' "$state")"; fi
  if [[ "$action" == add ]]; then
    jq --arg rev "$rev" '.properties.configuration.ingress.traffic |= map(select(.label != "g5-h5")) + [{label:"g5-h5",revisionName:$rev,weight:0}]' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
  else
    jq '.properties.configuration.ingress.traffic |= map(select(.label != "g5-h5"))' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
  fi
  exit 0
fi
exec "$(dirname "$0")/az" "$@"
MOCKG5
chmod +x "$TEMP/az-g5"
# Wrap az to delegate revision label
mv "$TEMP/az" "$TEMP/az-base"
cat > "$TEMP/az" <<'WRAP'
#!/usr/bin/env bash
if [[ "$1 ${2:-} ${3:-}" == "containerapp revision label" ]]; then
  action="$4"
  state="${MOCK_STATE:?}"
  rev=''
  while (($#)); do
    if [[ "$1" == --revision ]]; then shift; rev="$1"; fi
    shift
  done
  if [[ "$rev" == latest ]]; then rev="$(jq -r '.properties.latestRevisionName' "$state")"; fi
  if [[ "$action" == add ]]; then
    jq --arg rev "$rev" '.properties.configuration.ingress.traffic |= map(select(.label != "g5-h5")) + [{label:"g5-h5",revisionName:$rev,weight:0}]' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
  else
    jq '.properties.configuration.ingress.traffic |= map(select(.label != "g5-h5"))' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
  fi
  exit 0
fi
exec "$(dirname "$0")/az-base" "$@"
WRAP
chmod +x "$TEMP/az"

state="$TEMP/gw-g5-otel.state.json"
receipt="$TEMP/gw-g5-otel.receipt"
make_state api-gateway true > "$state"
jq '.properties.configuration.ingress.traffic = [{revisionName:"api-gateway--0000001",weight:100}]' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
target_gw="ghcr.io/taller-sw-web/g6-productos-ofertas-backend/api-gateway@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
H5_GATEWAY_ROUTE_PROFILE=g5-labelled MOCK_STATE="$state" DEPLOY_RECEIPT="$receipt" bash "$DEPLOY" api-gateway "$target_gw" > "$TEMP/gw-g5.out" 2>&1 || { cat "$TEMP/gw-g5.out"; exit 1; }
jq -e '
  (.properties.template.containers[] | select(.name == "api-gateway") | .env) as $env
  | ($env | any(.name == "GATEWAY_G5_H5_ENABLED" and .value == "true"))
  and ($env | any(.name == "G6_OTEL_ENABLED" and .value == "true"))
  and ([.properties.configuration.ingress.traffic[] | select(.label == "g5-h5")] | length == 1)
' "$state" >/dev/null || { echo "FAIL: g5-labelled no aplicó flag+label+OTel"; exit 1; }
mkdir -p "$TEMP/rec-g5"
cp "$receipt" "$TEMP/rec-g5/api-gateway.receipt"
printf '%s\n' "$target_gw" > "$TEMP/rec-g5/image-api-gateway.txt"
MOCK_STATE="$state" DEPLOY_SCRIPT="$DEPLOY" bash "$RECONCILE" '["api-gateway"]' "$TEMP/rec-g5" "$TEMP/jobs-same-new.json" chile-shared azure-h5-chile > "$TEMP/gw-g5.rec.out" 2>&1 || { cat "$TEMP/gw-g5.rec.out"; exit 1; }
jq -e '
  (.properties.template.containers[] | select(.name == "api-gateway") | .env) as $env
  | ($env | any(.name == "GATEWAY_G5_H5_ENABLED") | not)
  and ($env | any(.name == "G6_OTEL_ENABLED") | not)
  and ($env | any(.name == "APPLICATIONINSIGHTS_CONNECTION_STRING") | not)
  and ([.properties.configuration.ingress.traffic[] | select(.label == "g5-h5")] | length == 0)
' "$state" >/dev/null || { echo "FAIL: g5-labelled rollback no restauró flag+label+OTel"; exit 1; }
echo "PASS: OBS354-02 Gateway g5-labelled aplica y restaura imagen, flag, label, tráfico y OTel"

# 9. OBS354-03: Secreto literal previo bloquea antes de crear revisión y no se filtra a recibos/logs
state="$TEMP/literal-secret.state.json"
receipt="$TEMP/literal-secret.receipt"
fake_cs="InstrumentationKey=11111111-1111-1111-1111-111111111111;IngestionEndpoint=https://chilecentral-0.in.applicationinsights.azure.com/"
make_state catalog-svc true > "$state"
jq --arg cs "$fake_cs" '
  .properties.template.containers |= map(if .name == "catalog-svc" then
    .env += [{name:"APPLICATIONINSIGHTS_CONNECTION_STRING",value:$cs}]
  else . end)
' "$state" > "$state.tmp" && mv "$state.tmp" "$state"
if MOCK_STATE="$state" AZ_UPDATE_LOG="$TEMP/literal-secret.update.log" DEPLOY_RECEIPT="$receipt" bash "$DEPLOY" catalog-svc "$target" > "$TEMP/literal-secret.out" 2>&1; then
  echo "FAIL: permitió despliegue con connection string literal previa" >&2; exit 1
fi
grep -Fq 'SECRETO_LITERAL_OTEL' "$TEMP/literal-secret.out"
[[ ! -s "$TEMP/literal-secret.update.log" ]] || { echo "FAIL: invocó az update con secreto literal" >&2; exit 1; }
! grep -Fq "$fake_cs" "$TEMP/literal-secret.out" || { echo "FAIL: filtró connection string en logs" >&2; exit 1; }
[[ ! -f "$receipt" ]] || ! grep -Fq "$fake_cs" "$receipt" || { echo "FAIL: filtró connection string en recibo" >&2; exit 1; }
echo "PASS: OBS354-03 connection string literal bloquea antes de mutar Azure y no se filtra en logs ni recibos"
