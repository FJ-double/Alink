# N38 hosted Mac readiness-rejection witness (not a CI gate)

Retry job [144266287572](https://github.com/FJ-double/Alink/actions/runs/47108951503/job/144266287572)
ran macos-15 arm64, Node 24.23.0 and the locked tsx loader, with both inherited
N33 test files. Its readiness-rejection test failed at the non-ESRCH branch of
the post-exit signal-zero observation. The job did not report the original
errno. This optional runner targets just that exact unchanged named case:
**Readiness rejection cannot lose the already handed-over Mac group claim**.
Only the first, intentionally unsuccessful connector start is observed; the
test's second-generation cleanup still runs on success, unchanged.

## Preconditions for any future hosted attempt

- Independent review of the exact witness bytes, verified checkout including
  diagnostic chain `3fd3158`, and separate explicit authorization to run it.
- An isolated, unprivileged macos-15 ARM64 runner, Node v24.23.0 and project
  pnpm frozen lockfile's tsx. Record the runner image/build separately, comparing
  to retry job 144266287572. No real cloudflared or service, credentials, inherited
  secrets, directories, external endpoint, or product use. Retain only the
  redacted single receipt and test status. Do not rerun or alter the CI job.
- Exactly one attempt with the inherited test assertions and original
  signal-zero rule, through the opt-in command below. It checks the expected
  fixture, production-controller, diagnostic-adapter and helper hashes before
  launching. Running one file in a single worker removes the old cross-file
  scheduling variable; instrumentation overhead and runner differences
  mean this is not a controlled reproduction of the whole hosted job.

```sh
node experiments/n33-macos-connector-lifecycle/owned-exact-readiness-witness.mjs --run-exact-readiness-witness
```

The receipt orders the group's authenticated readiness notification, optional
direct-root result notification, parent's direct supervisor exit callback,
and first original signal-zero sample/refusal. It emits typed bounded
`code`, `errno`, `syscall` and a 10 ms time bucket, never IDs, paths,
raw errors or credentials. In this scenario no connector-started notification
is expected, since the first executable is synthetic and absent. A direct-root
result is not evidence that a guardian or other process was reaped. Any EPERM
allows up to twelve additional label-only signal-zero observations; they
cannot change the inherited failure or authorize reconnecting.

- EPERM after the exit callback followed by ESRCH would show a temporary
  refusal before later detectable absence in this case, consistent with,
  but not proof of, a reaping window.
- Persistent EPERM or a different errno leaves ownership unconfirmed and
  narrows what to investigate; it does not establish its underlying cause.
- First ESRCH and a passing test show only that the isolated attempt did not
  reproduce the current failure; it can't diagnose the old CI job.
- Missing probe/phase, contradicted readiness, signal, timeout or missed hash
  is not a successful evidence run. The inherited nonzero exit survives any
  diagnostic outcome; zero requires a validated trace plus clean test exit.

Portable pure checks (no processes or network):

```sh
node --test experiments/n33-macos-connector-lifecycle/owned-exact-readiness-witness.test.mjs
```
