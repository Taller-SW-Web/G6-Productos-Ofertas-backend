#Requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$ManifestPath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json -AsHashtable
[xml]$policy = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../policies/operation-secured.xml') -Raw
$expression = $policy.SelectSingleNode('/policies/inbound/set-variable[@name="authDenialReason"]').GetAttribute('value')
if (-not $expression.StartsWith('@{') -or -not $expression.EndsWith('}')) {
    throw 'La política de claims no tiene la forma esperada'
}
$body = $expression.Substring(2, $expression.Length - 3)
$source = @"
using System;
using System.Collections.Generic;
using System.Linq;
namespace G6ApimPolicyTest {
    public sealed class ClaimMap : Dictionary<string, string[]> {
        public string GetValueOrDefault(string key, string defaultValue) {
            return TryGetValue(key, out var values) ? string.Join(",", values) : defaultValue;
        }
    }
    public sealed class Jwt {
        public ClaimMap Claims { get; } = new ClaimMap();
        public string Subject { get; set; }
        public string[] Audiences { get; set; }
    }
    public sealed class MockContext {
        public Dictionary<string, object> Variables { get; } = new Dictionary<string, object>();
    }
    public static class AuthClaims {
        public static string Evaluate(string identity, string roles, string scopes, string clients, string audience,
                                      string type, string role, string scope, string client, string tokenAudience) {
            var token = new Jwt { Subject = client, Audiences = new[] {tokenAudience} };
            token.Claims.Add("tipo", new[] {type});
            token.Claims.Add("roles", new[] {role});
            token.Claims.Add("scope", new[] {scope});
            var context = new MockContext();
            context.Variables.Add("jwt", token);
            context.Variables.Add("expectedIdentityType", identity);
            context.Variables.Add("requiredRolesCsv", roles);
            context.Variables.Add("requiredScopesCsv", scopes);
            context.Variables.Add("allowedClientsCsv", clients);
            context.Variables.Add("m2mAudience", audience);
            $body
        }
    }
}
"@
Add-Type -TypeDefinition $source
function Assert-Claims([hashtable]$Operation, [string]$Expected, [string]$Type, [string]$Role, [string]$Scope, [string]$Client, [string]$Audience) {
    $result = [G6ApimPolicyTest.AuthClaims]::Evaluate(
        $Operation.identityType, ($Operation.roles -join ','), ($Operation.scopes -join ','),
        ($Operation.allowedClients -join ','), [string]$Operation.audience, $Type, $Role, $Scope, $Client, $Audience)
    if ($result -cne $Expected) {
        throw "La expresión de APIM devuelve '$result' en $($Operation.operationId); se esperaba '$Expected'"
    }
}
$cases = 0
foreach ($row in $manifest.operations) {
    if (-not $row.secured) { throw "La operación $($row.operationId) no declara JWT" }
    Assert-Claims $row 'identity' 'tipo-incorrecto' '' '' '' ''
    $cases++
    if ($row.authSchemes -contains 'userBearer') {
        if ($row.roles -notcontains 'GESTOR_COMERCIAL') {
            throw "La operación humana $($row.operationId) no exige el rol comercial"
        }
        Assert-Claims $row '' 'acceso' 'GESTOR_COMERCIAL' '' 'fixture-sub' ''
        Assert-Claims $row 'role' 'acceso' 'ROL_DE_PRUEBA_SIN_PERMISO' '' 'fixture-sub' ''
        Assert-Claims $row 'role' 'acceso' '' '' 'fixture-sub' ''
        $cases+=3
    } else {
        Assert-Claims $row 'identity' 'acceso' 'GESTOR_COMERCIAL' '' 'fixture-sub' ''
        $cases++
    }
    if ($row.authSchemes -contains 'serviceBearer') {
        if (-not $row.allowedClients.Count -or -not $row.scopes.Count -or -not $row.audience) {
            throw "La operación técnica $($row.operationId) requiere cliente, scope y audiencia explícitos"
        }
        foreach ($client in $row.allowedClients) {
            foreach ($scope in $row.scopes) {
                Assert-Claims $row '' 'servicio' '' $scope $client $row.audience
                Assert-Claims $row 'scope' 'servicio' '' 'scope:sin-permiso' $client $row.audience
                Assert-Claims $row 'client' 'servicio' '' $scope 'fixture-cliente-sin-permiso' $row.audience
                Assert-Claims $row 'audience' 'servicio' '' $scope $client 'fixture-audiencia-distinta'
                $cases+=4
            }
        }
    } else {
        Assert-Claims $row 'identity' 'servicio' '' 'scope:sin-permiso' 'fixture-cliente' 'api-productos'
        $cases++
    }
}
Write-Output "Identidades sintéticas: $cases casos sobre $($manifest.operations.Count) operaciones. Ejecución local de la expresión C# de autorización."
