@description('Ubicación admitida por Azure Monitor Workbooks del workspace existente')
param location string
param workspaceResourceId string
param serviceBusResourceId string
@description('Destinatarios autorizados; suministrar desde parámetros protegidos, nunca versionarlos')
@secure()
param notificationConfig object
@description('Porcentaje aprobado tras baseline. No se incluye valor inventado por defecto.')
@minValue(0)
@maxValue(100)
param httpErrorPercent int
@minValue(1)
param httpMinimumRequests int
@description('Referencia de evidencia de baseline/umbral aprobados')
@minLength(1)
param baselineEvidence string
@description('Activación solo mediante autorización operativa separada')
param alertsEnabled bool = false

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-g6-h6-operacion'
  location: 'global'
  properties: {
    groupShortName: 'G6H6'
    enabled: alertsEnabled
    emailReceivers: notificationConfig.emailReceivers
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

resource httpAlert 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = {
  name: 'ALT-H6-01'
  location: location
  properties: {
    description: '5xx por servicio. Baseline: ${baselineEvidence}. No incluye 4xx ni éxito terminal de 202.'
    severity: 2
    enabled: alertsEnabled
    scopes: [workspaceResourceId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT5M'
    autoMitigate: true
    muteActionsDuration: 'PT1H'
    criteria: {
      allOf: [{
        query: replace(loadTextContent('queries/alert-http.kql'), '__MIN_REQUESTS__', string(httpMinimumRequests))
        timeAggregation: 'Maximum'
        metricMeasureColumn: 'ErrorRate'
        dimensions: [{ name: 'AppRoleName', operator: 'Include', values: ['*'] }]
        operator: 'GreaterThan'
        threshold: httpErrorPercent
        failingPeriods: { numberOfEvaluationPeriods: 2, minFailingPeriodsToAlert: 2 }
      }]
    }
    actions: { actionGroups: [actionGroup.id] }
  }
}

resource deadLetterAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'ALT-H6-02'
  location: 'global'
  properties: {
    description: 'DLQ real por entidad Service Bus Basic; alerta con estado y resolución automática. Sin acciones periódicas por muestra.'
    severity: 2
    enabled: alertsEnabled
    scopes: [serviceBusResourceId]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    autoMitigate: true
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [{
        name: 'DeadletteredMessagesByQueue'
        metricNamespace: 'Microsoft.ServiceBus/namespaces'
        metricName: 'DeadletteredMessages'
        operator: 'GreaterThan'
        threshold: 0
        timeAggregation: 'Maximum'
        dimensions: [{ name: 'EntityName', operator: 'Include', values: ['*'] }]
        criterionType: 'StaticThresholdCriterion'
      }]
    }
    actions: [{ actionGroupId: actionGroup.id }]
  }
}

output workbookId string = workbook.id
output httpAlertId string = httpAlert.id
output deadLetterAlertId string = deadLetterAlert.id
