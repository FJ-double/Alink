# Alink review checkpoint N27

This is a source-review candidate, not a GitHub Release. The package version remains
`0.1.1-dev.2`. Roll back to N26, commit
[`d6ecd6611a361c4e073867ecb8789fbb65b6d1cb`](https://github.com/FJ-double/Alink/commit/d6ecd6611a361c4e073867ecb8789fbb65b6d1cb),
whose [Windows and macOS validation run](https://github.com/FJ-double/Alink/actions/runs/47028937414) passed.

## XLSX write protection

N26 fixed supplementary characters split across ZIP writer chunks. N27 guards against
a different problem: an XLSX containing malformed source XML text can decode as replacement
characters before an edit is made. When the write path detects that encoding problem,
`cell_set` and `cells_set` refuse the write before replacing the source or creating a backup.
A literal replacement character (U+FFFD) is valid text, not evidence of corruption.
The write path accepts UTF-8 (with or without its BOM) and BOM-marked UTF-16, and
writes UTF-8. This encoding guard is not a full workbook validator: it neither
repairs malformed workbooks nor changes inspect/search behavior.

## Exact-candidate validation

The two native CI jobs are defined in `.github/workflows/alink-ci.yml`. Windows
tests the final offline ZIP, including its bundled Node. macOS tests the installer
from the extracted Node-required tarball. Each uses private fixtures for installation,
interrupted-update recovery, and uninstall, and retains the separate data directory.
Check that both jobs passed for the exact candidate SHA before distribution; source review,
local runs, and the presence of a workflow file do not substitute for those results.
This workflow does not publish releases or packages.

The optional Go host source is pinned in `experiments/go-native-host`. These jobs
cover the default Node packages, not independently built hybrid binaries.
