param(
    [Parameter(Mandatory)][ValidatePattern('^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$')][string]$Hostname,
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9][a-z0-9-]*$')][string]$TeamName,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$Audience,
    [Parameter(Mandatory)][guid]$TunnelId
)
$ErrorActionPreference = 'Stop'
$privateDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'NekoCodexMobile'
$binary = Join-Path $privateDir 'tools\cloudflared.exe'
$credential = Join-Path $env:USERPROFILE ('.cloudflared\' + $TunnelId + '.json')
if (!(Test-Path -LiteralPath $credential -PathType Leaf)) { throw 'The local tunnel credential file is missing.' }
$template = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'config.example.yml') -Raw -Encoding UTF8
$config = $template.Replace('C:\Users\YOUR_WINDOWS_USER\.cloudflared\00000000-0000-0000-0000-000000000000.json', $credential.Replace("'","''"))
$config = $config.Replace('00000000-0000-0000-0000-000000000000',$TunnelId.ToString())
$config = $config.Replace('codex.example.com',$Hostname).Replace('YOUR_ZERO_TRUST_TEAM',$TeamName).Replace('YOUR_ACCESS_APPLICATION_AUD',$Audience)
$tempConfig = Join-Path $privateDir ('cloudflared-' + [guid]::NewGuid() + '.tmp')
$destination = Join-Path $privateDir 'cloudflared.yml'
try {
    [IO.File]::WriteAllText($tempConfig, $config, [Text.UTF8Encoding]::new($false))
    & $binary tunnel --config $tempConfig ingress validate
    if ($LASTEXITCODE -ne 0) { throw 'Cloudflare configuration rejected.' }
    Move-Item -LiteralPath $tempConfig -Destination $destination -Force
    Write-Output $destination
} finally {
    if (Test-Path -LiteralPath $tempConfig) { Remove-Item -LiteralPath $tempConfig }
}
