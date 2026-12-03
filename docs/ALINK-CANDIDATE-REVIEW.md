# Alink review checkpoint N24

Warm reads of sparse XLSX workbooks skip empty row positions in the cached
projection. Dense sheets and fragment-cursor validation retain positional
traversal. Pagination, ranges and cross-sheet cursors matched the previous
implementation in 48 comparison pages. Source tests: Mac 77 passed,
Windows 75 passed. Both isolated recovery runs and Windows offline
installation passed.

This branch is for source review and rollback, not a GitHub Release or
a binary distribution. The package version stays at 0.1.1-dev.2. The
previous verified checkpoint is N23 (c96ae3a). No private Git history, local
state, binaries, or dependencies are included.

The optional Go host source is pinned in experiments/go-native-host.
The CI definition remains an inactive template at scripts/alink-ci.yml.
