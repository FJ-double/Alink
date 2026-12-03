# N35 isolated connector version recipes

These fixtures do not enable a production connector, add an application entry
point, or read real credentials. Both keep public readiness false. The previous
ordinary stop and simulated supervisor-crash fixtures are independent evidence.

- [macOS Apple Silicon](../experiments/n35-macos-offline-connector/README.md):
  the N35 CI step first requires the same deny-network sandbox profile to
  reject a local socket. Only then does it use the existing desktop archive,
  and the recipe verifies the exact bundled bytes before running the pinned
  binary with fixed version-only arguments under that profile. If the witness
  cannot pass, CI reports the official recipe as skipped and runs the remaining
  nonsandbox negative cases. A failure after a successful witness is a failure,
  not an excuse to run without the sandbox.
- [Windows x64](../experiments/n33-windows-owned-job/README.md#n35-fixed-offline-windows-recipe-and-controller-exercise):
  CI runs four inert/negative recipe cases in a fresh lab, plus the previous
  ordinary Job and crash fixtures. The official N35 recipe is deliberately
  **not** run: a private Windows Job controls lifetime, not network egress.
  The inherited package's ordinary version smoke is separate from this recipe
  and does not establish an egress barrier or prove the N35 official recipe.

Neither result is a real tunnel, public URL, DNS, OAuth or external MCP-client
test. Actual connector activation and distribution are not authorized or
demonstrated by this review branch.
