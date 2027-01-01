"""Produce a private test fixture from VA without editing the original."""
from pathlib import Path
import sys
here=Path(__file__).resolve().parent
va=here.parent/'quality-phase-05a'
root=Path(sys.argv[1])
go=(va/'split.go.txt').read_text()
(root/'driver.go').write_text(go[:go.index('func echo()')]+(here/'echo.go.txt').read_text()+go[go.index('func source()'):])
