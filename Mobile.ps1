param(
    [ValidateSet('Start','Stop','Rollback')][string]$Action = 'Start',
    [ValidatePattern('^https://[a-z0-9.-]+$')][string]$Origin,
    [ValidatePattern('^[A-Za-z0-9._-]{1,150}$')][string]$ApprovalInstance,
    [switch]$ReadOnly
)
$ErrorActionPreference = 'Stop'
$privateDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'NekoCodexMobile'
$running = Join-Path $privateDir 'running.json'
$entry = Join-Path $PSScriptRoot 'mobile.py'
if ($ReadOnly -and ($Origin -or $ApprovalInstance -or $Action -eq 'Rollback')) {
    throw 'Local read-only mode supports Start or Stop without an origin or approval bridge.'
}

function Read-Running {
    if (!(Test-Path -LiteralPath $running -PathType Leaf)) { return }
    $info = Get-Content -LiteralPath $running -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($info.run -notmatch '^[a-f0-9]{32}$') { throw 'Invalid local run marker.' }
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$info.pid)
    if ($process -and $process.Name -match '^python(w)?\.exe$' -and
        $process.CommandLine -and $process.CommandLine.Contains($entry)) { return $info }
}

$lock = [Threading.Mutex]::new($false, "Local\NekoCodexMobile-8791")
$held = $false
try {
    try { $held = $lock.WaitOne(15000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another start or stop is in progress.' }
    $active = Read-Running
    if ($active -and $ReadOnly -and !$active.readOnly) { throw 'A writable gateway is running. It was left alone.' }
    if ($Action -ne 'Start') {
        if ($Action -eq 'Rollback') {
            $connector = Join-Path $privateDir 'tools\cloudflared.exe'
            $config = Join-Path $privateDir 'cloudflared.yml'
            $configArgument = '(?i)(?:^|\s)--config\s+"?' + [regex]::Escape($config) + '"?(?:\s|$)'
            $candidates = Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'"
            foreach ($candidate in $candidates) {
                if ($candidate.ExecutablePath -eq $connector -and $candidate.CommandLine -match $configArgument -and
                    $candidate.CommandLine -match '(?:^|\s)run(?:\s|$)') {
                    $owned = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
                    if ($owned -and $owned.Path -eq $connector -and
                        [Math]::Abs(($owned.StartTime - $candidate.CreationDate).TotalSeconds) -lt 1) {
                        $owned.Kill()
                        if (!$owned.WaitForExit(5000)) { throw 'Tunnel connector is still running.' }
                    }
                }
            }
        }
        if ($active) {
            $marker = Join-Path $privateDir ('stop-' + $active.run)
            [IO.File]::WriteAllText($marker, '')
            $limit = [DateTime]::UtcNow.AddSeconds(25)
            while ((Read-Running) -and [DateTime]::UtcNow -lt $limit) { Start-Sleep -Milliseconds 250 }
            if (Read-Running) { throw 'Gateway still stopping. The desktop was left running.' }
        }
        Write-Output 'Local mobile gateway is off.'
        return
    }
    if ($active) {
        if ([bool]$active.readOnly -ne [bool]$ReadOnly) { throw 'The gateway is already running in a different mode.' }
        if ($Origin -or $ApprovalInstance) { throw 'Stop the running gateway before changing its origin or approval connection.' }
        Write-Output 'Already running at http://127.0.0.1:8791/'
        return
    }
    if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 8791) {
        throw 'Port 8791 is already in use.'
    }
    $python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
    $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    if (!$package) { throw 'The Windows Codex Desktop package is required.' }
    $codexBin = Join-Path $package.InstallLocation 'app\resources\codex.exe'
    if (!(Test-Path -LiteralPath $codexBin -PathType Leaf)) { throw 'Bundled Codex executable missing.' }
    if (!(Test-Path -LiteralPath $privateDir)) {
        if ($ReadOnly) { throw 'The existing private bridge configuration is required.' }
        [IO.Directory]::CreateDirectory($privateDir) | Out-Null
    }
    if ((Get-Item -LiteralPath $privateDir).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Private state must be a local directory.'
    }
    $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $privateDir
    $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $privateAcl = $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and
        $rules[0].IdentityReference -eq $userSid -and $rules[0].AccessControlType -eq 'Allow' -and
        $rules[0].FileSystemRights -eq 'FullControl' -and $rules[0].InheritanceFlags -eq $inherit
    if (!$privateAcl) {
        if ($ReadOnly) { throw 'The private state directory ACL needs attention; it was left alone.' }
        $dacl = [Security.AccessControl.DirectorySecurity]::new()
        $dacl.SetAccessRuleProtection($true,$false)
        $dacl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $userSid,'FullControl',$inherit,'None','Allow'))
        $directory = Get-Item -LiteralPath $privateDir
        if ($PSVersionTable.PSEdition -eq 'Core') {
            [IO.FileSystemAclExtensions]::SetAccessControl($directory,$dacl)
        } else {
            $directory.SetAccessControl($dacl)
        }
    }
    $childArgs = @('-B', ('"{0}"' -f $entry), '--data', ('"{0}"' -f $privateDir),
                   '--codex', ('"{0}"' -f $codexBin))
    if ($Origin) { $childArgs += @('--origin', $Origin) }
    if ($ApprovalInstance) { $childArgs += @('--approval-instance', $ApprovalInstance) }
    if ($ReadOnly) { $childArgs += '--read-only' }
    $child = Start-Process -FilePath $python -ArgumentList $childArgs -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
    $limit = [DateTime]::UtcNow.AddSeconds(12)
    do {
        Start-Sleep -Milliseconds 200
        if ($child.HasExited) { throw 'Gateway failed to start. Set a local access password in RoamDeck, then check private state, Python and port 8791.' }
        $live = Read-Running
    } while ((!$live -or $live.pid -ne $child.Id) -and [DateTime]::UtcNow -lt $limit)
    if (!$live -or $live.pid -ne $child.Id) { throw 'Startup was not confirmed.' }
    if ($ReadOnly) { Write-Output 'Local read-only gateway is ready at http://127.0.0.1:8791/' }
    else { Write-Output 'Local mobile gateway is ready at http://127.0.0.1:8791/' }
} finally {
    if ($held) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
