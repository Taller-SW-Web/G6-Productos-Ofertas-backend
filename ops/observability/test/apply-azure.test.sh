#!/usr/bin/env bash
set -Eeuo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
cat > "$tmp/bin/az" <<'MOCK'
#!/usr/bin/env bash
set -Eeuo pipefail
state="$MOCK_STATE"
printf '%s\n' "$*" >> "$state/calls"
read_state() { cat "$state/$1"; }
write_state() { printf '%s' "$2" > "$state/$1"; }
case "$1 $2 $3" in
  'account show '*) printf 'subscription-id\n' ;;
  'containerapp env show'*)
    destination="$(read_state destination)"
    if [[ "$*" == *"--query properties.appLogsConfiguration.destination"* ]]; then printf '%s\n' "$destination"; else printf '{"id":"/subscriptions/test/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/env","properties":{"appLogsConfiguration":{"destination":"%s"}}}\n' "$destination"; fi ;;
  'monitor log-analytics workspace show'*) printf '/subscriptions/test/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/law\n' ;;
  'monitor action-group show'*) printf '/subscriptions/test/resourceGroups/rg/providers/Microsoft.Insights/actionGroups/ag\n' ;;
  'monitor diagnostic-settings categories list'*) printf '{"value":[{"name":"ContainerAppConsoleLogs"},{"name":"ContainerAppSystemLogs"}]}\n' ;;
  'monitor diagnostic-settings list'*) printf '{"value":%s}\n' "$(read_state diagnostics)" ;;
  'deployment group what-if'*) exit 0 ;;
  'containerapp env update'*)
    while (($#)); do if [[ "$1" == --logs-destination ]]; then write_state destination "$2"; fi; shift; done ;;
  'deployment group create'*)
    if [[ "${MOCK_FAIL_DEPLOY:-false}" == true ]]; then exit 7; fi
    write_state diagnostics '[{"name":"g6-h6-centralized-logs","properties":{"workspaceId":"/subscriptions/test/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/law","logs":[{"category":"ContainerAppConsoleLogs","enabled":true},{"category":"ContainerAppSystemLogs","enabled":true}]}}]' ;;
  'monitor scheduled-query show'*) printf '{"name":"ALT-H6-01","enabled":true}\n' ;;
  *) printf 'Unexpected az mock command: %s\n' "$*" >&2; exit 90 ;;
esac
MOCK
chmod +x "$tmp/bin/az"
export PATH="$tmp/bin:$PATH" MOCK_STATE="$tmp"
run_apply() { (cd "$root" && OBS_RESOURCE_GROUP=rg OBS_CONTAINERAPP_ENVIRONMENT=env OBS_WORKSPACE_NAME=law OBS_ALERTS_ENABLED=true "$@" bash ops/observability/apply-azure.sh); }
reset_state() { printf '%s' "$1" > "$tmp/destination"; printf '%s' "$2" > "$tmp/diagnostics"; : > "$tmp/calls"; }
reset_state none '[]'
OBS_WHAT_IF_ONLY=true run_apply >/dev/null
grep -q 'deployment group what-if' "$tmp/calls"
! grep -Eq 'containerapp env update|deployment group create' "$tmp/calls"
echo 'PASS preflight/what-if mode performs no writes'
reset_state none '[]'
run_apply >/dev/null
[[ "$(cat "$tmp/destination")" == azure-monitor ]]
run_apply >/dev/null
[[ "$(grep -c 'deployment group create' "$tmp/calls")" == 2 ]]
[[ "$(grep -c 'containerapp env update' "$tmp/calls")" == 1 ]]
echo 'PASS first apply and repeated apply are idempotent'
reset_state none '[]'
if MOCK_FAIL_DEPLOY=true run_apply >/dev/null 2>&1; then echo 'Expected simulated deployment failure' >&2; exit 1; fi
[[ "$(cat "$tmp/destination")" == none ]]
[[ "$(grep -c 'containerapp env update' "$tmp/calls")" == 2 ]]
echo 'PASS failed deployment restores only the prior ACA destination'
reset_state log-analytics '[]'
if run_apply >/dev/null 2>&1; then echo 'Expected unsafe legacy destination to block preflight' >&2; exit 1; fi
! grep -Eq 'containerapp env update|deployment group create' "$tmp/calls"
echo 'PASS unsafe legacy destination blocks before writes'
