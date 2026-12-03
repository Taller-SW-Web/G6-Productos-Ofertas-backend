#!/usr/bin/env bash
set -Eeuo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
rg="${OBS_RESOURCE_GROUP:-rg-g6-aca-chile}"
env_name="${OBS_CONTAINERAPP_ENVIRONMENT:-env-g6-phase1-chile}"
workspace_name="${OBS_WORKSPACE_NAME:-law-g6-apim-chile}"
alerts_enabled="${OBS_ALERTS_ENABLED:-false}"
what_if_only="${OBS_WHAT_IF_ONLY:-false}"
setting_name='g6-h6-centralized-logs'
[[ "$alerts_enabled" == true || "$alerts_enabled" == false ]] || { echo 'OBS_ALERTS_ENABLED debe ser true/false.' >&2; exit 2; }
[[ "$what_if_only" == true || "$what_if_only" == false ]] || { echo 'OBS_WHAT_IF_ONLY debe ser true/false.' >&2; exit 2; }

az account show --only-show-errors --query id -o tsv >/dev/null
env_json="$(az containerapp env show -g "$rg" -n "$env_name" --only-show-errors -o json)"
env_id="$(jq -r '.id' <<<"$env_json")"
original_destination="$(jq -r '.properties.appLogsConfiguration.destination // "none"' <<<"$env_json")"
[[ "$original_destination" == none || "$original_destination" == azure-monitor ]] || {
  echo 'PREFLIGHT_BLOCKED: el destino legacy log-analytics requiere procedimiento de recuperación con su configuración previa.' >&2
  exit 3
}
workspace_id="$(az monitor log-analytics workspace show -g "$rg" -n "$workspace_name" --only-show-errors --query id -o tsv)"
action_group_id="$(az monitor action-group show -g "$rg" -n ag-g6-h6-observabilidad --only-show-errors --query id -o tsv)"
[[ -n "$workspace_id" && -n "$action_group_id" ]] || { echo 'PREFLIGHT_BLOCKED: workspace o Action Group existente no encontrado.' >&2; exit 3; }
categories="$(az monitor diagnostic-settings categories list --resource "$env_id" --only-show-errors -o json)"
for category in ContainerAppConsoleLogs ContainerAppSystemLogs; do
  jq -e --arg category "$category" 'any(.value[]?; .name == $category)' <<<"$categories" >/dev/null || {
    echo "PREFLIGHT_BLOCKED: la categoría $category no está anunciada por el ACA Environment actual." >&2
    exit 3
  }
done
settings="$(az monitor diagnostic-settings list --resource "$env_id" --only-show-errors -o json)"
existing_count="$(jq '.value | length' <<<"$settings")"
existing_setting="$(jq --arg name "$setting_name" '.value[]? | select(.name == $name)' <<<"$settings")"
diagnostic_setting_drift=false
if [[ -z "$existing_setting" && "$existing_count" -ge 5 ]]; then
  echo 'PREFLIGHT_BLOCKED: el ACA Environment alcanzó el máximo de cinco diagnostic settings.' >&2
  exit 3
fi
if [[ -n "$existing_setting" ]]; then
  if ! jq -e --arg workspace "$workspace_id" '
    (.properties.workspaceId | ascii_downcase) == ($workspace | ascii_downcase) and
    ([.properties.logs[] | select(.enabled == true) | .category] | sort) == (["ContainerAppConsoleLogs","ContainerAppSystemLogs"] | sort)
  ' <<<"$existing_setting" >/dev/null; then
    diagnostic_setting_drift=true
  fi
fi

params="$root/ops/observability/parameters.chile.example.json"
what_if="$(az deployment group what-if -g "$rg" -f "$root/ops/observability/main.bicep" \
  -p "@$params" "alertsEnabled=$alerts_enabled" \
  --only-show-errors -o json)"
changes="$(jq -ce '.changes // .properties.changes // error("what-if no devolvió changes")' <<<"$what_if")" || {
  echo 'PREFLIGHT_BLOCKED: no se pudo interpretar el resultado ARM what-if.' >&2
  exit 3
}
drift_count="$(jq '[.[] | select(.changeType == "Create" or .changeType == "Modify")] | length' <<<"$changes")"
if [[ "$diagnostic_setting_drift" == true && "$drift_count" == 0 ]]; then
  echo 'PREFLIGHT_BLOCKED: el diagnostic setting reservado muestra drift, pero ARM what-if no propone corregirlo.' >&2
  exit 3
fi
unsafe_changes="$(jq -r '[.[] | select(.changeType != "Create" and .changeType != "Modify" and .changeType != "NoChange" and .changeType != "Ignore") | .resourceId // .id // .changeType] | .[]' <<<"$changes")"
[[ -z "$unsafe_changes" ]] || {
  printf 'PREFLIGHT_BLOCKED: what-if contiene operaciones no permitidas (delete/unsupported/unknown): %s\n' "$unsafe_changes" >&2
  exit 3
}
unexpected_changes="$(jq -r '
  [ .[]
    | select(.changeType == "Create" or .changeType == "Modify")
    | (.resourceId // .id // "") as $id
    | select(
        (
          ($id | ascii_downcase | contains("/providers/microsoft.insights/diagnosticsettings/g6-h6-centralized-logs")) or
          ($id | ascii_downcase | contains("/providers/microsoft.insights/workbooks/")) or
          ($id | ascii_downcase | endswith("/providers/microsoft.insights/scheduledqueryrules/alt-h6-01")) or
          ($id | ascii_downcase | endswith("/providers/microsoft.insights/scheduledqueryrules/alt-h6-03"))
        ) | not
      )
    | $id
  ] | .[]
' <<<"$changes")"
[[ -z "$unexpected_changes" ]] || {
  printf 'PREFLIGHT_BLOCKED: what-if detectó drift fuera del alcance declarado: %s\n' "$unexpected_changes" >&2
  exit 3
}
if [[ "$what_if_only" == true ]]; then
  printf 'PASS preflight/what-if únicamente: ACA=%s, workspace=%s, ARM changes=%s; sin escrituras\n' "$env_name" "$workspace_name" "$drift_count"
  exit 0
fi

needs_apply=false
if [[ "$original_destination" != azure-monitor || "$drift_count" -gt 0 || "$diagnostic_setting_drift" == true ]]; then needs_apply=true; fi
if [[ "$needs_apply" == false ]]; then
  printf 'PASS estado deseado verificado; sin drift ARM ni escrituras: ACA=%s, workspace=%s\n' "$env_name" "$workspace_name"
  exit 0
fi

changed_destination=false
rollback() {
  status=$?
  if [[ $status -ne 0 && "$changed_destination" == true ]]; then
    echo "RECOVERY: restaurando el destino ACA previo ($original_destination); esto no revierte cambios ARM ya aplicados parcialmente." >&2
    az containerapp env update -g "$rg" -n "$env_name" --logs-destination "$original_destination" --only-show-errors -o none || {
      echo 'RECOVERY_FAILED: restauración del destino requiere intervención operativa.' >&2
    }
  fi
  exit "$status"
}
trap rollback EXIT
if [[ "$original_destination" != azure-monitor ]]; then
  az containerapp env update -g "$rg" -n "$env_name" --logs-destination azure-monitor --only-show-errors -o none
  changed_destination=true
fi
if [[ "$drift_count" -gt 0 ]]; then
  az deployment group create -g "$rg" -f "$root/ops/observability/main.bicep" \
    -p "@$params" "alertsEnabled=$alerts_enabled" \
    --only-show-errors -o none
else
  echo 'PASS ARM sin drift; se conserva únicamente la actualización necesaria del destino ACA.'
fi

updated="$(az monitor diagnostic-settings list --resource "$env_id" --only-show-errors -o json)"
jq -e --arg name "$setting_name" --arg workspace "$workspace_id" '
  any(.value[]?; .name == $name and (.properties.workspaceId | ascii_downcase) == ($workspace | ascii_downcase) and
    ([.properties.logs[] | select(.enabled == true) | .category] | sort) == (["ContainerAppConsoleLogs","ContainerAppSystemLogs"] | sort))
' <<<"$updated" >/dev/null || { echo 'POSTCHECK_FAIL: diagnostic setting incompleto o no aplicado.' >&2; exit 4; }
[[ "$(az containerapp env show -g "$rg" -n "$env_name" --only-show-errors --query 'properties.appLogsConfiguration.destination' -o tsv)" == azure-monitor ]] || {
  echo 'POSTCHECK_FAIL: ACA Environment no quedó en destino azure-monitor.' >&2
  exit 4
}
if [[ "$alerts_enabled" == true ]]; then
  az monitor scheduled-query show -g "$rg" -n ALT-H6-01 --only-show-errors --query '{name:name,enabled:properties.enabled}' -o json | jq -e '.enabled == true' >/dev/null
  az monitor scheduled-query show -g "$rg" -n ALT-H6-03 --only-show-errors --query '{name:name,enabled:properties.enabled}' -o json | jq -e '.enabled == true' >/dev/null
fi
changed_destination=false
trap - EXIT
printf 'PASS infraestructura observabilidad: ACA=%s, workspace=%s, HTTPLogs=excluded-for-privacy, alerts=%s\n' "$env_name" "$workspace_name" "$alerts_enabled"
