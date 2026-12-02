@description('Ubicación admitida por Azure Monitor Workbooks del workspace existente')
param location string
param workspaceResourceId string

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

output workbookId string = workbook.id
