@description('Ubicación admitida por Azure Monitor Workbooks del workspace existente')
param location string
param workspaceResourceId string
@description('Resource ID del ACA Environment existente; diagnóstico centralizado y no mutación de apps')
param containerAppEnvironmentResourceId string
@description('Umbral fijo de errores por intervalo. Cero alerta al primer 5xx observado.')
@minValue(0)
param httpErrorCountThreshold int = 0
@description('Umbral inicial de bytes facturables en ventana de 24 h; alerta, no cuota')
@minValue(100000000)
param dailyIngestionAlertThresholdBytes int = 500000000
@description('Activación solo mediante autorización operativa separada')
param alertsEnabled bool = false

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' existing = {
  name: 'ag-g6-h6-observabilidad'
}

resource acaEnvironment 'Microsoft.App/managedEnvironments@2025-07-01' existing = {
  name: last(split(containerAppEnvironmentResourceId, '/'))
}

resource acaLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'g6-h6-centralized-logs'
  scope: acaEnvironment
  properties: {
    workspaceId: workspaceResourceId
    logs: [
      { category: 'ContainerAppConsoleLogs', enabled: true }
      { category: 'ContainerAppSystemLogs', enabled: true }
    ]
    metrics: []
  }
}

resource workbook 'Microsoft.Insights/workbooks@2023-06-01' = {
  name: guid(workspaceResourceId, 'g6-h6-observabilidad')
  location: location
  kind: 'shared'
  properties: {
    displayName: 'G6 H6 Observabilidad'
    sourceId: workspaceResourceId
    category: 'workbook'
    serializedData: loadTextContent('workbook.json')
  }
}

resource httpAlert 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = if (alertsEnabled) {
  name: 'ALT-H6-01'
  location: location
  properties: {
    description: '5xx observados por eventos de error no muestreados en AppTraces. No incluye 4xx ni éxito terminal de 202.'
    severity: 2
    enabled: alertsEnabled
    scopes: [workspaceResourceId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT5M'
    autoMitigate: true
    muteActionsDuration: 'PT1H'
    criteria: {
      allOf: [{
        query: replace(loadTextContent('queries/alert-http.kql'), '__ERROR_COUNT_THRESHOLD__', string(httpErrorCountThreshold))
        timeAggregation: 'Total'
        metricMeasureColumn: 'Errors5xx'
        dimensions: [{ name: 'AppRoleName', operator: 'Include', values: ['*'] }]
        operator: 'GreaterThan'
        threshold: 0
        failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
      }]
    }
    actions: { actionGroups: [actionGroup.id] }
  }
}

resource ingestionAlert 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = if (alertsEnabled) {
  name: 'ALT-H6-03'
  location: location
  properties: {
    description: 'G6 daily billed ingestion warning. Alert-only; does not cap or stop telemetry.'
    severity: 3
    enabled: alertsEnabled
    scopes: [workspaceResourceId]
    evaluationFrequency: 'PT1H'
    windowSize: 'PT24H'
    autoMitigate: false
    muteActionsDuration: 'PT24H'
    criteria: {
      allOf: [{
        query: loadTextContent('queries/alert-ingestion.kql')
        timeAggregation: 'Maximum'
        metricMeasureColumn: 'BilledBytes'
        operator: 'GreaterThan'
        threshold: dailyIngestionAlertThresholdBytes
        failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
      }]
    }
    actions: { actionGroups: [actionGroup.id] }
  }
}

resource deadLetterAlert 'Microsoft.Insights/metricAlerts@2018-03-01' existing = {
  name: 'ALT-H6-02'
}

output workbookId string = workbook.id
output httpAlertId string = alertsEnabled ? httpAlert.id : ''
output ingestionAlertId string = alertsEnabled ? ingestionAlert.id : ''
output retainedDeadLetterAlertId string = deadLetterAlert.id
output acaDiagnosticSettingId string = acaLogs.id
