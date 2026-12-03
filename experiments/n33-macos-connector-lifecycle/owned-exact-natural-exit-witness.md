# Optional evidence for the exact N38 natural-root test

Run on a disposable Mac scratch checkout based on diagnostic commit
`844b3b7f0183a2f2ebc2680163e9caca2eb191fb`:

```sh
node experiments/n33-macos-connector-lifecycle/owned-exact-natural-exit-witness.mjs --run-inherited-natural-exit-witness
```

This runs only the original **Naturally exited root still empties its group**
assertions from their original fixture. The launcher first verifies the exact
unchanged fixture bytes and the already reviewed diagnostic adapter bytes. It
does not run an alternative version of the fixture. The temporary preload
matches only its already-owned, exact detached supervisor spawn. It records the
parent's `ChildProcess` exit callback before the original observer and records
a direct-root result only if received on that supervisor's private channel.
A guardian reap is not inferred from either event.

The observer does not replace the system call or its outcome: it calls the
original signal-zero probe and returns or rethrows the same result to the
inherited test. After an original EPERM, it separately collects at most 12
label-only probes, at 25 ms spacing and a 320 ms budget. Supplemental sampling
cannot affect the assertion or make the gate accept EPERM. The launcher
retains the inherited test process's nonzero exit code and returns zero only
with a validated trace, an exact zero test exit and no interruption. It emits allowlisted
phase labels and 10 ms-bucketed relative times, not the raw Node reporter,
PIDs, paths, IPC values, credentials, or raw OS errors. It does not inspect
system processes, change permissions, publish, or start a network service.

Pure checks are runnable on Cloud independently:

```sh
node --test experiments/n33-macos-connector-lifecycle/owned-exact-natural-exit-witness.test.mjs
```

The preload has small observation overhead; the sequence is not a guarantee
of scheduler timing, nor proof of which kernel branch caused a denial.
