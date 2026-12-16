"""Opt-in, private IPv4 listener sharing the running bridge's native client and receipts."""
import hashlib
import ipaddress
import os
import secrets
import subprocess
import sys
import threading
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path

from mobile import Gateway, Handler
from sync_view import Updates
from vendor.bridge_auth import Auth, password_record


PRIVATE = tuple(map(ipaddress.ip_network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))
POWERSHELL = Path(os.environ.get('SystemRoot', 'C:/Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
DISCOVER = """
$ErrorActionPreference = "Stop"
foreach ($connection in (Get-NetConnectionProfile)) {
  if ($connection.NetworkCategory -ne 'Private') { continue }
  foreach ($address in (Get-NetIPAddress -InterfaceIndex $connection.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {
    if ($address.AddressState -eq 'Preferred' -and !$address.SkipAsSource) {
      Write-Output ($address.IPAddress + '/' + $address.PrefixLength)
    }
  }
}
"""


def candidate(value):
    interface = ipaddress.IPv4Interface(value)
    net = interface.network
    if (net.prefixlen > 30 or not any(net.subnet_of(block) for block in PRIVATE)
            or interface.ip in (net.network_address, net.broadcast_address)):
        raise ValueError('请选择专用局域网的 IPv4 地址')
    return interface


def private_networks():
    result = subprocess.run([str(POWERSHELL), '-NoProfile', '-NonInteractive', '-Command', DISCOVER],
                            capture_output=True, timeout=12, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    networks = []
    for line in result.stdout.decode('ascii', errors='ignore').splitlines():
        try:
            address = str(candidate(line.strip()))
        except ValueError:
            continue
        if address not in networks:
            networks.append(address)
    return networks


def rule_args(interface, port, program, allow):
    interface = candidate(interface)
    if port not in (8791, 8792):
        raise ValueError('不支持的局域网端口')
    key = hashlib.sha256(f'{program}|{interface}'.encode()).hexdigest()[:10]
    target = [f'name=RoamDeck LAN TCP {port} {key}', 'dir=in', 'profile=private', 'protocol=TCP',
              f'localip={interface.ip}', f'remoteip={interface.network}', f'localport={port}', f'program={program}']
    operation = ['add','rule',*target,'action=allow','enable=yes','edge=no'] if allow else ['delete','rule',*target]
    return ['advfirewall','firewall',*operation]


def firewall(interface, port, allow):
    python = Path(__file__).resolve().parent.parent / 'runtime/python.exe'
    if not python.is_file() or python.resolve() != Path(sys.executable).resolve():
        raise ValueError('请从完整的程序目录启动后再设置防火墙')
    if allow and interface not in private_networks():
        raise ValueError('网卡已变化')
    args = rule_args(interface, port, python, allow)
    netsh = POWERSHELL.parents[2] / 'netsh.exe'
    # Only the signed Windows utility receives elevation. No script, Python
    # interpreter, saved credentials or user-supplied command runs as admin.
    if allow:
        existing = subprocess.run([str(netsh),'advfirewall','firewall','show','rule',args[4],'profile=private'],
                                  capture_output=True, timeout=8, creationflags=subprocess.CREATE_NO_WINDOW)
        if existing.returncode == 0:
            return
    launch = r"""$ErrorActionPreference = 'Stop'
    $child = Start-Process -FilePath "$env:SystemRoot\System32\netsh.exe" -Verb RunAs -WindowStyle Hidden -ArgumentList $env:ROAMDECK_RULE -Wait -PassThru
    exit $child.ExitCode"""
    subprocess.run([str(POWERSHELL), '-NoProfile', '-NonInteractive', '-Command', launch],
                   env={**os.environ, 'ROAMDECK_RULE':subprocess.list2cmdline(args)}, check=True,
                   capture_output=True, timeout=100, creationflags=subprocess.CREATE_NO_WINDOW)


class Pairing(Auth):
    """A code authenticates one phone for this activation, never the desktop password."""

    def __init__(self, parent):
        self.parent = parent
        self.device = None
        self.code = self.new_code()
        super().__init__({'mode':'password', 'username':'lan', 'sessionHours':6, **password_record(self.code)})

    @staticmethod
    def new_code():
        return f'{secrets.randbelow(100_000_000):08d}'

    def permitted(self, address):
        with self.lock:
            return (self.device in (None, address) and self.parent.permitted(address)
                    and super().permitted(address))

    def login(self, username, password, address, user_agent='', client=None, remember=None):
        with self.lock:
            token, session = super().login(username, password, address, user_agent, client)
            self.device = address
            self.sessions = {self.key(token): session}
            previous = self.code
            while previous == self.code:
                self.code = self.new_code()
            self.config.update(password_record(self.code))
            return token, session

    def view(self):
        with self.lock:
            paired = any(self.valid(s) for s in self.sessions.values())
            return {'code':self.code, 'device':self.device or '', 'paired':paired}


class LanGateway(Gateway):
    """A second, exact-address socket. Never extend the loopback/tunnel origin map."""

    lan = True

    def __init__(self, bridge, address, port):
        if bridge.read_only or bridge.approval:
            raise ValueError('局域网只支持桌面收发桥')
        self.interface = candidate(address)
        self.scope = uuid.uuid4().hex
        self.updates = Updates()
        self.auth = Pairing(bridge.auth)
        self.cookie_name = 'roamdeck_lan_session'
        self.read_only, self.approval, self.approval_sessions = False, None, {}
        self.receipts, self.native, self.codex_home = bridge.receipts, bridge.native, bridge.codex_home
        self.stopping = threading.Event()
        ThreadingHTTPServer.__init__(self, (str(self.interface.ip), port), Handler)
        host = f'{self.interface.ip}:{self.server_port}'
        self.url = 'http://' + host
        self.origins = {host:self.url}

    def verify_request(self, request, client_address):
        ip = ipaddress.IPv4Address(client_address[0])
        net = self.interface.network
        return (not self.stopping.is_set() and ip in net and ip not in (net.network_address, net.broadcast_address)
                and self.auth.parent.permitted(str(ip)))
