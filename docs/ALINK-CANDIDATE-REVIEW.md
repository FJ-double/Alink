# Alink review checkpoint N25

Source-review candidate, not a GitHub Release. The package version remains 0.1.1-dev.2.
N24 (c7f5c297856efd973ce15336058a7d3b0f18e4d6) remains the rollback checkpoint.

The two native CI jobs are defined in `.github/workflows/alink-ci.yml`. Windows
tests the final offline ZIP (including its bundled Node); macOS tests the installer
from the extracted Node-required tarball. Each uses private fixtures for installation,
interrupted-update recovery and uninstall, and retains the separate data directory.
Both jobs must succeed for the exact candidate before distribution. Source review,
local runs and the presence of a workflow file are not substitutes for those results.
No release or binary distribution is performed by this workflow.

The optional Go host source is pinned in `experiments/go-native-host`. These
jobs cover the default Node packages, not independently built hybrid binaries.
