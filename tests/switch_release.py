"""Simulate a portable upgrade entirely under disposable copies."""
from pathlib import Path
import shutil
import sys
import tempfile
from unittest.mock import patch

root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'deploy'))
from switch_portable import ACTIVE, NEW, BACKUP, R7, V0_21_2, V0_22_0, switch, verify


def test(base):
    with tempfile.TemporaryDirectory(prefix='rd-version-test-') as tmp:
        copy=Path(tmp).resolve()
        release=copy/'release'
        release.mkdir()
        live=release/ACTIVE
        old=root/'release'/BACKUP
        shutil.copytree(old if old.is_dir() else root/'release'/ACTIVE,live)
        shutil.copytree(base/NEW,release/NEW)
        previous = 'RoamDeck-v0.21.2-win-x64'
        shutil.copytree(root/'release'/previous,release/previous)
        assert switch(copy,check=True)==live
        with patch('switch_portable.active_process',return_value=True):
            try:
                switch(copy)
            except RuntimeError:
                pass
            else:
                raise AssertionError('open program was replaced')
        assert not (release/BACKUP).exists()
        assert switch(copy)==live and verify(live,(V0_22_0,))==V0_22_0
        assert verify(release/BACKUP,(R7,))==R7
        assert switch(copy)==live
        assert switch(copy,restore_v0_21_2=True)==live and verify(live,(V0_21_2,))==V0_21_2
        assert switch(copy)==live and verify(live,(V0_22_0,))==V0_22_0
        assert len(list(release.glob(previous+'.saved-*')))==1
        assert verify(release/BACKUP,(R7,))==R7
        try:
            switch(copy,legacy=True)
        except RuntimeError:
            pass
        else:
            raise AssertionError('old shortcut allowed downgrade')
        assert switch(copy,rollback=True)==live and verify(live,(R7,))==R7
        assert not (release/BACKUP).exists()
        assert len(list(release.glob(NEW+'.saved-*')))==2
        (release/NEW/'bridge/web/app.js').write_text('bad fixture',encoding='utf8')
        try:
            switch(copy)
        except RuntimeError:
            pass
        else:
            raise AssertionError('invalid payload not rejected')
        verify(live,(R7,))
        print('PASS temporary upgrade, fixed path, running guard, backup, repeat, rollback, changed-file rejection')


if __name__=='__main__':
    test(Path(sys.argv[1]).resolve() if len(sys.argv)>1 else root/'release')
