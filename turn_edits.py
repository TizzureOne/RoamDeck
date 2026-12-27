"""Undo recorded text edits from one completed native turn. No client paths or patch text."""
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
import stat
import tempfile

from chat import change_name, file_change


class UndoConflict(ValueError):
    pass


def require(ok):
    if not ok:
        raise UndoConflict('文件、路径或修改记录已变化，整轮未撤销。')


HUNK = re.compile(r'@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*')
NO_EOL = r'\ No newline at end of file'
MAX_FILE = 4*1024*1024


def reverse_update(current, diff):
    """Apply exact unified hunks in order, without offsets, fuzz or guessing."""
    eol = '\r\n' if '\r\n' in current else '\n'
    clean = current.replace(eol,'\n')
    require('\r' not in clean and (eol=='\n' or clean.replace('\n',eol)==current))
    source = clean.splitlines(keepends=True)
    lines = diff.splitlines()
    result = []
    i = cursor = 0
    while i<len(lines):
        hunk = HUNK.fullmatch(lines[i])
        require(hunk)
        i += 1
        old,old_size,new,new_size = hunk.groups()
        a,b = int(old_size or '1'),int(new_size or '1')
        at = int(new)-int(b>0)
        require(cursor<=at and at+b<=len(source))
        result.extend(source[cursor:at])
        require(len(result)==int(old)-int(a>0))
        previous, expected = [],[]
        while i<len(lines) and not lines[i].startswith('@@ '):
            row = lines[i]
            require(row and row[0] in ' +-')
            value = row[1:]+'\n'
            i += 1
            if i<len(lines) and lines[i]==NO_EOL:
                value = row[1:]
                i += 1
            if row[0]!='+':
                previous.append(value)
            if row[0]!='-':
                expected.append(value)
        require(len(previous)==a and len(expected)==b and source[at:at+b]==expected)
        result.extend(previous)
        cursor = at+b
    require(i and all(line.endswith('\n') for line in result[:-1]))
    return ''.join(result+source[cursor:]).replace('\n',eol)


def full_text(raw, edit):
    if not re.match(r'(?:--- |diff --git |@@ -\d)',raw):
        return raw.encode('utf-8')
    # A whole-file patch is reversible only if it consists of one complete hunk.
    header,*lines = edit['diff'].splitlines()
    match = HUNK.fullmatch(header)
    require(match)
    added = edit['kind']=='add'
    amount = int(match[4 if added else 2] or '1')
    require(int(match[2 if added else 4] or '1')==0)
    end = '\n'
    if lines and lines[-1]==NO_EOL:
        lines.pop()
        end = ''
    require(len(lines)==amount and all(line.startswith('+' if added else '-') for line in lines))
    return ('\n'.join(line[1:] for line in lines)+end).encode('utf-8')


def normal(info):
    return not (stat.S_ISLNK(info.st_mode) or getattr(info,'st_file_attributes',0)&stat.FILE_ATTRIBUTE_REPARSE_POINT)


def snapshot(path):
    # Reject junctions and symlinks, even on a parent of the project itself.
    for parent in reversed(path.parents):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and normal(info))
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None,None
    require(normal(info) and stat.S_ISREG(info.st_mode) and info.st_nlink==1
            and info.st_size<=MAX_FILE and info.st_mode&stat.S_IWUSR)
    with path.open('rb') as stream:
        actual = os.fstat(stream.fileno())
        require(os.path.samestat(info,actual))
        data = stream.read(MAX_FILE+1)
    require(len(data)==info.st_size and b'\0' not in data)
    data.decode('utf-8')
    return data,(info.st_dev,info.st_ino,info.st_mtime_ns,info.st_mode)


@dataclass
class Replacement:
    path: Path
    name: str
    original: bytes | None
    identity: tuple | None
    restored: bytes | None

    def summary(self):
        action = 'remove' if self.restored is None else 'restore' if self.original is None else 'edit'
        return {'name':self.name,'action':action}


def plan(cwd,turn):
    require(turn.get('status')=='completed' and type(turn.get('completedAt')) is int and turn['completedAt']>0)
    root = Path(str(cwd).removeprefix('\\\\?\\'))
    require(root.is_absolute() and root not in (root.parent,Path.home()) and '..' not in root.parts
            and not str(root).startswith(('\\\\','//')))
    grouped = {}
    size = 0
    for item in turn['items']:
        if item.get('type')!='fileChange' or item.get('status')!='completed':
            continue
        require(item.get('changes') and re.fullmatch(r'[\w.-]{1,200}',item.get('id','')))
        for i,change in enumerate(item['changes']):
            name = change_name(cwd,change.get('path'))
            kind = change.get('kind') or {}
            require(name and not (kind.get('move_path') or kind.get('movePath')))
            require(not any(re.fullmatch(r'(?i)(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?',p)
                            or '~' in p for p in Path(name).parts))
            edit = file_change(cwd,item,i)
            require(edit and len(edit['diff'])<=MAX_FILE)
            size += len(edit['diff'])
            require(size<=16*1024*1024)
            grouped.setdefault(Path(name),[]).append((change['diff'],edit))
    require(0<len(grouped)<=128)
    files = []
    for key,changes in grouped.items():
        path = root/key
        original,identity = snapshot(path)
        if identity:
            require(identity[2] < (turn['completedAt']+1)*1_000_000_000)
        restored = original
        for raw,edit in reversed(changes):
            if edit['kind']=='update':
                require(restored is not None)
                restored = reverse_update(restored.decode('utf-8'),edit['diff']).encode('utf-8')
            elif edit['kind']=='add':
                require(restored==full_text(raw,edit))
                restored = None
            else:
                require(restored is None)
                restored = full_text(raw,edit)
        require(restored is None or len(restored)<=MAX_FILE)
        size += len(original or b'')+len(restored or b'')
        require(size<=48*1024*1024)
        if original!=restored:
            files.append(Replacement(path,key.as_posix(),original,identity,restored))
    require(files)
    return files


def fingerprint(files):
    digest = hashlib.sha256()
    for file in files:
        digest.update(repr((str(file.path),file.identity)).encode())
        for value in (file.original,file.restored):
            digest.update(b'-' if value is None else b'+'+hashlib.sha256(value).digest())
    return digest.hexdigest()


def place(source, destination):
    # Never overwrite a file that appeared after the last check.
    if os.name=='nt':
        source.rename(destination)
    else:
        os.link(source,destination)
        source.unlink()


def install_file(path, file, directory):
    require(snapshot(path)==(file.original,file.identity))
    if file.original is not None:
        path.rename(directory/'original')
        require(snapshot(directory/'original')==(file.original,file.identity))
    if file.restored is not None:
        place(directory/'restored',path)


def apply_plan(files,authorize):
    staging,success = [],False
    try:
        for file in files:
            require(snapshot(file.path)==(file.original,file.identity))
            directory = Path(tempfile.mkdtemp(dir=file.path.parent,prefix='.roam-undo-'))
            staging.append((file,directory))
            if file.restored is not None:
                staged = directory/'restored'
                with staged.open('xb') as stream:
                    stream.write(file.restored)
                    stream.flush()
                    os.fsync(stream.fileno())
                if file.identity:
                    staged.chmod(stat.S_IMODE(file.identity[3]))
        # All files and the session must still match before the first change.
        for file,_ in staging:
            require(snapshot(file.path)==(file.original,file.identity))
        authorize()
        completed = set()
        try:
            for file,directory in staging:
                install_file(file.path,file,directory)
                completed.add(file.path)
        except Exception:
            failed = False
            for file,directory in reversed(staging):
                try:
                    if file.path in completed and file.restored is not None:
                        require(snapshot(file.path)[0]==file.restored)
                        file.path.rename(directory/'restored')
                    if (directory/'original').exists():
                        place(directory/'original',file.path)
                except (OSError,ValueError):
                    failed = True
            if failed:
                raise RuntimeError('恢复遇到冲突，原件保留在相应目录的 .roam-undo- 文件夹。') from None
            raise
        success = True
    finally:
        for _,directory in staging:
            try:
                if success:
                    (directory/'original').unlink(missing_ok=True)
                (directory/'restored').unlink(missing_ok=True)
                directory.rmdir()
            except OSError:
                pass  # A recovery copy must not be removed on rollback failure.
