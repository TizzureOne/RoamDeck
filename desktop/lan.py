"""Opt-in, private IPv4 listener sharing the running bridge's native client and receipts."""
import hashlib
import ipaddress
import json
import os
import secrets
import subprocess
import sys
import threading
import time
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path

from mobile import Gateway, Handler
from sync_view import Updates
from vendor.bridge_auth import Auth, password_record


PRIVATE = tuple(map(ipaddress.ip_network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))
TAILNET = ipaddress.IPv4Network('100.64.0.0/10')
TAILSCALE = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Tailscale/tailscale.exe'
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


class TailscaleError(ValueError):
    pass


def tailscale_network():
    """Read the local daemon's node addresses. Never infer membership from a subnet route."""
    try:
        result = subprocess.run([str(TAILSCALE), 'status', '--json'], stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=5, check=True,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        data = json.loads(result.stdout)
    except FileNotFoundError:
        raise TailscaleError('未找到 Tailscale，请先在电脑安装 Windows 版并登录。') from None
    except (OSError, subprocess.SubprocessError, ValueError):
        raise TailscaleError('无法读取 Tailscale 状态，请确认电脑上的 Tailscale 服务正在运行。') from None

    def node_ip(node):
        if isinstance(node, dict) and isinstance(node.get('ID'), str) and node['ID']:
            addresses = node.get('TailscaleIPs')
            for address in addresses if isinstance(addresses, list) else ():
                try:
                    if isinstance(address, str) and ipaddress.IPv4Address(address) in TAILNET:
                        return address
                except ValueError:
                    continue

    state = data.get('BackendState') if isinstance(data, dict) else None
    if state in ('NeedsLogin', 'NeedsMachineAuth'):
        raise TailscaleError('请先在电脑登录 Tailscale，并确认设备已获准加入网络。')
    if state != 'Running' or not isinstance(data.get('Self'), dict) or data['Self'].get('Online') is not True:
        raise TailscaleError('电脑上的 Tailscale 未连接，请先连接后再试。')
    address = node_ip(data['Self'])
    if not address:
        raise TailscaleError('Tailscale 没有可用的 100.64.0.0/10 IPv4 地址。')
    peers = {address:data['Self']['ID']}
    nodes = data.get('Peer')
    for node in nodes.values() if isinstance(nodes, dict) else ():
        ip = node_ip(node)
        if ip and ip != address:
            peers[ip] = node['ID']
    return address, peers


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


class TailscalePeers:
    """Gate both private listeners on the current node and the daemon's peer list."""
    def __init__(self, network):
        self.address, self.peers = network
        self.local_node = self.peers[self.address]
        self.lock = threading.RLock()
        self.error = ''
        self.checked = time.monotonic()

    def poll(self):
        if time.monotonic() - self.checked >= 15:
            self.refresh()

    def refresh(self):
        try:
            address, peers = tailscale_network()
        except TailscaleError as exc:
            with self.lock:
                self.error = str(exc)
                self.checked = time.monotonic()
            return
        with self.lock:
            self.checked = time.monotonic()
            if address != self.address or peers.get(address) != self.local_node:
                self.error = '电脑的 Tailscale 设备或地址已变化，请关闭后重新开启入口。'
            else:
                self.peers = peers
                self.error = ''

    def unavailable(self):
        with self.lock:
            return self.error or ('正在重新确认 Tailscale 连接。' if time.monotonic() - self.checked > 35 else '')

    def node(self, address):
        with self.lock:
            return None if self.unavailable() else self.peers.get(address)


class TailscalePairing(Pairing):
    """A Tailscale IP alone is not a device identity or a login."""
    def __init__(self, parent, network):
        super().__init__(parent)
        self.network = TailscalePeers(network)
        self.phone_node = None

    def unavailable(self):
        error = self.network.unavailable()
        if not error and self.device and self.network.node(self.device) != self.phone_node:
            return '找不到原手机，请检查它的 Tailscale 连接。更换设备需关闭后重新开启入口。'
        return error

    def permitted(self, address):
        with self.lock:
            return bool(self.network.node(address)) and not self.unavailable() and super().permitted(address)

    def login(self, username, password, address, user_agent='', client=None, remember=None):
        with self.lock, self.network.lock:
            result = super().login(username, password, address, user_agent, client)
            self.phone_node = self.network.node(address)
            return result

    def view(self):
        with self.lock:
            error = self.unavailable()
            return {**super().view(), 'error':error, 'code':'' if error else self.code}


class LanGateway(Gateway):
    """A second, exact-address socket. Never extend the loopback/tunnel origin map."""

    lan = True
    cookie_name = 'roamdeck_lan_session'

    def pairing(self, parent, address):
        return candidate(address), Pairing(parent)

    def __init__(self, bridge, address, port):
        if bridge.read_only or bridge.approval:
            raise ValueError('手机配对只支持桌面收发桥')
        self.interface, self.auth = self.pairing(bridge.auth, address)
        self.scope = uuid.uuid4().hex
        self.updates = Updates()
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

class TailscaleGateway(LanGateway):
    tailscale = True
    cookie_name = 'roamdeck_tailscale_session'

    def pairing(self, parent, network):
        return ipaddress.IPv4Interface(network[0]), TailscalePairing(parent, network)

    def verify_request(self, request, client_address):
        return not self.stopping.is_set() and self.auth.permitted(client_address[0])

    def service_actions(self):
        # This runs on the listener, even while the desktop window is in the tray.
        if not self.stopping.is_set():
            self.auth.network.poll()
