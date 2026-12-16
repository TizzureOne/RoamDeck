"""Verified, local portable upgrade. No downloads, package deletion or rule edits."""
import argparse
import ctypes
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid

ROOT = Path(__file__).resolve().parents[1]
if not (ROOT/'release').is_dir():
    raise RuntimeError('缺少 release 文件夹。')
if (ROOT/'desktop/windows_runtime.py').is_file():
    sys.path.append(str(ROOT/'desktop'))
from windows_runtime import desktop_running


R7 = '4a763a57a36920a876e145d2075933be3e5de02f4c7a29fc7e7b893a92fb4955'
R8 = 'ddad85b0a0867b938786fc9fe1c09d18fd9900d9660c4cc76617c1c5061f183b'
R9 = 'b53d2402082db30366f34df5ddde8e82e8d33872870b9253a74c24176976b01f'
R10 = 'fb8844636f9c5ec6f8ee000c7d2df128bfa6402b91c2e6cb027a3e58c8bc37a4'
R11 = 'ff4e3df696aa5e4c778592a1c0b5cb3dae443f0d724540ddaa35e0982638a301'
R12 = 'f1d82f207e475d6dfa67bfeec72542bddc9f4ae6a4e36be97e9a2d42f9795c1f'
R13 = '82aeb7e9fd834077bd86f63f7fa149442ddd5b03cf02d4bd7b6cf581dcdc4f61'
R14 = 'e2362fd1ac7e7e5c38dc07ded96488adc54307a3c9e4cf675aa822f239a3e141'
R15 = '4a78d51913f37bbf0e328b616b008e9942808aa6edeff3690de4533976c01374'
R16 = '7189b3c6a2cdc3bada363a89e94e8c912262f41c98993f818462ffc3b9381c15'
R17 = 'd2626a7f958a88d058470dc32b8db356653a3748023e5810282922b548c4a0fd'
R18 = '19b82434584f412dd7bee0d49e0d8ef73762af3e6ba3e84b4f61c80210aacd93'
R19 = '2cfb2305fe5c633bf5314450085966e3e419428a66410617cb27fbebb79bd521'
R20 = '6d6bdc0d00103d2c2a5e1e3fa47dd0e8e994ee8286bf634db25e64f6ddc32435'
ACTIVE = 'RoamDeck-1.0.0-r7-win-x64'
R21 = '15d2e6d9bce91d3604e3819757e1af4750a435acfc82a3d0d329dc344eaadb1a'
R21_1 = '89d3aaabc141dffea0fc4906230d076661c16955eae644091b1cb25a9021b0c8'
V0_21_2 = 'a5331ce2905315a9292ee587a316de2fc21866264721412440dd31c8d197b148'
V0_22_0 = 'fd5849020ff34730b8b27102cc703d4a19a85b1141de80496a55e6a7d85b0d27'
NEW = 'RoamDeck-v0.22.0-win-x64'
BACKUP = ACTIVE+'.original'
VERSIONS = {R7: ACTIVE, R8: 'RoamDeck-1.0.0-r8-win-x64', R9: 'RoamDeck-1.0.0-r9-win-x64',
            R10: 'RoamDeck-1.0.0-r10-win-x64', R11: 'RoamDeck-1.0.0-r11-win-x64',
            R12: 'RoamDeck-1.0.0-r12-win-x64', R13: 'RoamDeck-1.0.0-r13-win-x64',
            R14: 'RoamDeck-1.0.0-r14-win-x64', R15: 'RoamDeck-1.0.0-r15-win-x64',
            R16: 'RoamDeck-1.0.0-r16-win-x64', R17: 'RoamDeck-1.0.0-r17-win-x64', R18: 'RoamDeck-1.0.0-r18-win-x64',
            R19: 'RoamDeck-1.0.0-r19-win-x64', R20: 'RoamDeck-1.0.0-r20-win-x64',
            R21: 'RoamDeck-1.0.0-r21-win-x64', R21_1: 'RoamDeck-1.0.0-r21.1-win-x64',
            V0_21_2: 'RoamDeck-v0.21.2-win-x64', V0_22_0: NEW}


def digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source,'sha256').hexdigest()


def child(folder, name):
    path=folder/name
    if not folder.is_absolute() or path.resolve().parent!=folder or path.resolve()!=path:
        raise RuntimeError('路径不在原便携目录内，已停止。')
    return path


def verify(folder, expected):
    manifest=child(folder,'SHA256SUMS.txt')
    current=digest(manifest)
    if current not in expected:
        raise RuntimeError('版本或文件清单不匹配，请保留原目录并核对。')
    names={manifest.name}
    for line in manifest.read_text('utf8').splitlines():
        sha, relative=line.split('  ',1)
        path=folder/relative
        if (not re.fullmatch('[0-9a-f]{64}',sha) or path.resolve()!=path or not path.is_relative_to(folder)
                or not path.is_file() or digest(path)!=sha):
            raise RuntimeError('文件校验未通过，已停止。请检查便携版是否完整。')
        names.add(relative)
    for path in folder.rglob('*'):
        if path.resolve()!=path or (path.is_file() and path.relative_to(folder).as_posix() not in names):
            raise RuntimeError('目录里有额外文件或链接，已保留原状。请先核对。')
    return current


def active_process(folder):
    return any(desktop_running(folder/name) for name in ('RoamDeck.exe','runtime/python.exe'))


def switch(root, *, rollback=False, check=False, legacy=False, restore_r9=False, restore_r10=False,
           restore_r11=False, restore_r12=False, restore_r13=False, restore_r14=False, restore_r15=False,
           restore_r16=False, restore_r17=False, restore_r18=False, restore_r19=False, restore_r20=False,
           restore_r21=False, restore_r21_1=False, restore_v0_21_2=False):
    release=child(root.resolve(),'release')
    live=child(release,ACTIVE)
    wanted=(R7 if rollback else V0_21_2 if restore_v0_21_2 else R21_1 if restore_r21_1 else R21 if restore_r21 else R20 if restore_r20 else R19 if restore_r19 else R18 if restore_r18 else R17 if restore_r17 else R16 if restore_r16 else R15 if restore_r15
            else R14 if restore_r14 else R13 if restore_r13
            else R12 if restore_r12 else R11 if restore_r11 else R10 if restore_r10 else R9 if restore_r9
            else R8 if legacy else V0_22_0)
    version=VERSIONS[wanted]
    source=child(release,version)
    backup=child(release,BACKUP)
    current=verify(live,VERSIONS)
    if current in (R9,R10,R11,R12,R13,R14,R15,R16,R17,R18,R19,R20,R21,R21_1,V0_21_2,V0_22_0) and wanted==R8:
        raise RuntimeError('已安装更新版本。请使用新版漫游终端快捷方式，未降级。')
    if current!=wanted:
        verify(backup if rollback else source,(wanted,))
    if check:
        return live
    if active_process(live) or desktop_running(source/'RoamDeck.exe'):
        raise RuntimeError('请先等任务结束，退出共享启动的 Codex 和漫游终端，再双击此快捷方式。')
    if current==wanted:
        return live
    if current==R7:
        if backup.exists():
            raise RuntimeError('已有 r7 备份，未覆盖任何文件。')
        destination=backup
    else:
        verify(backup,(R7,))
        destination=child(release,VERSIONS[current]+'.saved-'+uuid.uuid4().hex[:12])
    if rollback:
        staged=backup
    else:
        staged=child(release,version+'.staging-'+uuid.uuid4().hex[:12])
        shutil.copytree(source,staged,symlinks=True)
        verify(staged,(wanted,))
    # Recheck absolute sibling paths immediately before moving any tree.
    for path in (live,staged,destination):
        child(release,path.name)
    if destination.exists() or active_process(live):
        raise RuntimeError('原目录正在使用或备份路径已存在，未做切换。')
    live.rename(destination)
    try:
        staged.rename(live)
    except OSError:
        if not live.exists():
            destination.rename(live)
        raise
    return live


def main(*, legacy=False):
    parser=argparse.ArgumentParser()
    actions=parser.add_mutually_exclusive_group(required=True)
    actions.add_argument('--check',action='store_true')
    actions.add_argument('--install',action='store_true')
    actions.add_argument('--upgrade-direct',action='store_true')
    actions.add_argument('--rollback',action='store_true')
    actions.add_argument('--restore-r9',action='store_true')
    actions.add_argument('--restore-r10',action='store_true')
    actions.add_argument('--restore-r11',action='store_true')
    actions.add_argument('--restore-r12',action='store_true')
    actions.add_argument('--restore-r13',action='store_true')
    actions.add_argument('--restore-r14',action='store_true')
    actions.add_argument('--restore-r15',action='store_true')
    actions.add_argument('--restore-r16',action='store_true')
    actions.add_argument('--restore-r17',action='store_true')
    actions.add_argument('--restore-r18',action='store_true')
    actions.add_argument('--restore-r19',action='store_true')
    actions.add_argument('--restore-r20',action='store_true')
    actions.add_argument('--restore-r21',action='store_true')
    actions.add_argument('--restore-r21-1',action='store_true')
    actions.add_argument('--restore-v0-21-2',action='store_true')
    args=parser.parse_args()
    try:
        folder=switch(ROOT,rollback=args.rollback,check=args.check,legacy=legacy,
                      restore_r9=args.restore_r9,restore_r10=args.restore_r10,restore_r11=args.restore_r11,
                      restore_r12=args.restore_r12,restore_r13=args.restore_r13,restore_r14=args.restore_r14,
                      restore_r15=args.restore_r15,restore_r16=args.restore_r16,restore_r17=args.restore_r17,
                      restore_r18=args.restore_r18,restore_r19=args.restore_r19,restore_r20=args.restore_r20,
                      restore_r21=args.restore_r21,restore_r21_1=args.restore_r21_1,
                      restore_v0_21_2=args.restore_v0_21_2)
        if args.check:
            print('PASS verified portable paths and payloads, active instance:',active_process(folder))
            return
        if args.install:
            verify(folder,(V0_22_0,))
            print('PASS installed v0.22.0 at the existing path without launching')
            return
        env={**os.environ,'ROAMDECK_DIRECT_ONCE':'1'}
        subprocess.Popen([str(folder/'RoamDeck.exe')],cwd=folder,env=env,
                         stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    except (OSError,RuntimeError,ValueError) as exc:
        if args.check or args.install:
            raise
        ctypes.windll.user32.MessageBoxW(None,str(exc),'漫游终端 · 版本切换',0x30)
        raise SystemExit(1)


if __name__=='__main__':
    main()
