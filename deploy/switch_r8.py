"""Compatibility for the original r8 and rollback shortcuts."""
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from switch_portable import main

if __name__ == '__main__':
    main(legacy=True)
