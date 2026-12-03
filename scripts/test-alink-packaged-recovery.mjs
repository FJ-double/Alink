// The normal source suite uses TS entry points. Run its crash/recovery scenario
// again using the distribution's updater, CLI and (on Windows) bundled Node.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export function testPackagedRecovery(bundle) {
  execFileSync(process.execPath, ["--import", "tsx", "--test",
    "--test-name-pattern=^Alink can restore an interrupted installation switch",
    "src/alink-update.test.ts"], {
    cwd: resolve(import.meta.dirname, ".."), stdio: "inherit", windowsHide: true,
    env: { ...process.env, ALINK_TEST_PACKAGE_ROOT: bundle }, timeout: 150_000,
  });
}
