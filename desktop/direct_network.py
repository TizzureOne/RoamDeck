"""Private NIC selection and a fixed-port IPv6-only Windows firewall exception."""
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from direct_settings import DirectError, PORT

SYSTEM = Path(os.environ.get('SystemRoot','C:/Windows')) / 'System32'
PS = SYSTEM / 'WindowsPowerShell/v1.0/powershell.exe'
# MSFT_NetRoute.State=0 (Alive), NetworkCategory=1 (Private), interface
# and media both up, AddressFamily=23 (IPv6), AddressState=4 (Preferred).
DISCOVER = r"""
$ErrorActionPreference='Stop'
$ns='root/StandardCimv2'
# Read the same local providers without loading the Net* cmdlet modules.
$routes=@(Get-CimInstance -Namespace $ns -ClassName MSFT_NetRoute -Filter "DestinationPrefix='::/0' AND State=0" | Sort-Object RouteMetric)
$profiles=@(Get-CimInstance -Namespace $ns -ClassName MSFT_NetConnectionProfile -Filter 'NetworkCategory=1')
$origins=@{1='Manual';3='Dhcp';4='Link';5='Random'}
foreach ($route in $routes) {
  $idx=[int]$route.InterfaceIndex
  if (!$idx -or $profiles.InterfaceIndex -notcontains $idx) { continue }
  $adapter=Get-CimInstance -Namespace $ns -ClassName MSFT_NetAdapter -Filter "InterfaceIndex=$idx"
  if (!$adapter.HardwareInterface -or $adapter.Virtual -or $adapter.InterfaceOperationalStatus -ne 1 -or $adapter.MediaConnectState -ne 1) { continue }
  $addresses=Get-CimInstance -Namespace $ns -ClassName MSFT_NetIPAddress -Filter "InterfaceIndex=$idx AND AddressFamily=23 AND AddressState=4"
  foreach ($item in $addresses) {
    if ($item.SkipAsSource -eq $false -and $item.IPAddress -match '^[23]' -and $item.PreferredLifetime.TotalSeconds -gt 90) {
      [PSCustomObject]@{nic=$adapter.InterfaceGuid;ip=$item.IPAddress;origin=$origins[[int]$item.SuffixOrigin]} | ConvertTo-Json -Compress
    }
  }
}
"""


def pick_address(rows, nic=None, active=None):
    choices=[]
    for idx,row in enumerate(rows):
        if not row.get('nic') or (nic and nic!=row['nic']):
            continue
        address=ipaddress.IPv6Address(row['ip'])
        if not address.is_global or address not in ipaddress.ip_network('2000::/3'):
            continue
        rank={'Manual':0,'Dhcp':1,'Link':2,'Random':3}.get(row.get('origin'),4)
        choices.append((str(address)!=active,rank,idx,row['nic'],str(address)))
    if not choices:
        raise DirectError('未找到原专用网卡的公网 IPv6，请检查网线、路由与网络类型。')
    return min(choices)[-2:]


def discover(nic=None,active=None,*,timeout=60):
    try:
        result=subprocess.run([str(PS),'-NoProfile','-NonInteractive','-Command',DISCOVER],
                              check=True,capture_output=True,timeout=timeout,creationflags=subprocess.CREATE_NO_WINDOW)
        rows=[json.loads(line) for line in result.stdout.decode('ascii').splitlines() if line.strip()]
        return pick_address(rows,nic,active)
    except (OSError,subprocess.SubprocessError,json.JSONDecodeError):
        raise DirectError('无法确认专用网卡，请检查 Windows 网络服务。') from None


def rule_args(program,allow):
    key=hashlib.sha256(str(program).casefold().encode()).hexdigest()[:12]
    target=[f'name=RoamDeck IPv6 HTTPS {PORT} {key}','dir=in','profile=private','protocol=TCP',
            'localip=2000::/3','remoteip=2000::/3',f'localport={PORT}',f'program={program}']
    operation=['add','rule',*target,'action=allow','enable=yes','edge=no'] if allow else ['delete','rule',*target]
    return ['advfirewall','firewall',*operation]


CHECK_RULE=r"""
$ErrorActionPreference='Stop'
# A path-only migration keeps the rule name originally derived from the portable path.
$rules=@(Get-NetFirewallRule -PolicyStore ActiveStore -DisplayName "RoamDeck IPv6 HTTPS $env:RD_PORT *" -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -eq $env:RD_RULE -or
        ($_.DisplayName -cmatch '^RoamDeck IPv6 HTTPS [0-9]+ [0-9a-f]{12}$' -and
         ($_ | Get-NetFirewallApplicationFilter).Program -eq $env:RD_PROGRAM) })
if ($rules.Count -eq 0) { 'missing'; exit 0 }
if ($rules.Count -ne 1) { 'conflict'; exit 0 }
$r=$rules[0]
$application=$r | Get-NetFirewallApplicationFilter
$port=$r | Get-NetFirewallPortFilter
$addr=$r | Get-NetFirewallAddressFilter
if ($r.Enabled -eq 'True' -and $r.Direction -eq 'Inbound' -and $r.Profile -eq 'Private' -and
    $r.Action -eq 'Allow' -and $r.EdgeTraversalPolicy -eq 'Block' -and $application.Program -eq $env:RD_PROGRAM -and
    $port.Protocol -in @('TCP','6') -and ($port.LocalPort -join ',') -eq $env:RD_PORT -and
    ($addr.LocalAddress -join ',') -eq '2000::/3' -and ($addr.RemoteAddress -join ',') -eq '2000::/3') {
    $r.DisplayName
} else { 'conflict' }
"""


def matching_rule(program):
    env={**os.environ,'RD_RULE':rule_args(program,True)[4].removeprefix('name='),
         'RD_PROGRAM':str(program),'RD_PORT':str(PORT)}
    try:
        check=subprocess.run([str(PS),'-NoProfile','-NonInteractive','-Command',CHECK_RULE],
                   env=env,capture_output=True,check=True,timeout=18,creationflags=subprocess.CREATE_NO_WINDOW)
        status=check.stdout.decode('ascii').strip()
    except (OSError,subprocess.SubprocessError,ValueError):
        status='unknown'
    if status=='conflict':
        raise DirectError('同名规则与本程序、专用网络或端口范围不一致。请先核对 Windows 防火墙。')
    if status == 'missing':
        return None
    if not re.fullmatch(rf'RoamDeck IPv6 HTTPS {PORT} [0-9a-f]{{12}}',status):
        raise DirectError('无法核对 Windows 防火墙规则。请稍后重试。')
    return status


def change_firewall(allow):
    program=Path(__file__).resolve().parent.parent/'runtime/python.exe'
    if not program.is_file() or program.resolve()!=Path(sys.executable).resolve():
        raise DirectError('仅可为当前程序的运行环境设置防火墙。')
    existing=matching_rule(program)
    if bool(existing)==allow:
        return
    args=rule_args(program,allow)
    if allow:
        discover()
    else:
        args[4]='name='+existing
    launch=r"""$ErrorActionPreference='Stop'
    $p=Start-Process -FilePath "$env:SystemRoot\System32\netsh.exe" -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList $env:RD_HTTPS
    exit $p.ExitCode"""
    try:
        subprocess.run([str(PS),'-NoProfile','-NonInteractive','-Command',launch],
                       env={**os.environ,'RD_HTTPS':subprocess.list2cmdline(args)},capture_output=True,
                       check=True,timeout=100,creationflags=subprocess.CREATE_NO_WINDOW)
    except (OSError,subprocess.SubprocessError):
        pass  # A slow administrator prompt can still have completed.
    if bool(matching_rule(program))!=allow:
        raise DirectError('Windows 未确认防火墙操作，请检查管理员提示。')
