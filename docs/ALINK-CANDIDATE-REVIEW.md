# Alink review checkpoint N23

Source tests: Mac 76 passed, Windows 74 passed. Mac and Windows rollback/recovery and Windows offline installation passed. In isolated comparisons, 4,000 response pages and 32 document pages matched.

This branch is for source review and rollback. It is not a GitHub Release or a binary distribution. The package version stays at 0.1.1-dev.2; identify these checkpoints by Git commit. No private Git history, local state, binaries or dependencies are included.

The optional Go host source lives in `experiments/go-native-host` and is pinned to the tested Go source. The CI definition is kept as an inactive template at `scripts/alink-ci.yml`. No workflow is enabled on this branch.
