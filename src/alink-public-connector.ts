import { isAbsolute, join } from "node:path";

/** N31 private native prototype. Not wired to production settings, MCP or admin routes. */
export interface PublicConnectorLease {
  version: 1;
  deviceId: string;
  generation: number;
  publicHost: string;
  gateway: "local-mcp-gateway";
  expiresAt: number;
  token: string;
}
export type PublicConnectorPhase = "unsupported" | "idle" | "starting" | "running" | "stopping" | "failed";
export interface PublicConnectorStatus {
  readonly phase: PublicConnectorPhase;
  // A running connector cannot attest HTTPS/OAuth/MCP reachability.
  readonly publicReady: false;
  readonly reason?: "invalid-lease" | "start-failed" | "exited" | "lease-expired" | "stop-unconfirmed";
}
export interface OwnedConnectorChild {
  /** Request shutdown of this owned instance only. An acknowledgement is not proof of exit. */
  stop(): Promise<void>;
  /** Resolve only when all processes owned by this instance are gone; reject if proof is lost. */
  readonly closed: Promise<unknown>;
}
interface ConnectorOptions {
  readonly deviceId: string;
  readonly expectedPublicHost: string;
  // The private authenticated device channel will provide this verifier.
  // No unverified caller body, global API key or local Owner Token is accepted here.
  validateLease(value: unknown): Promise<PublicConnectorLease>;
  startOwned(lease: PublicConnectorLease): Promise<OwnedConnectorChild>;
  now?: () => number;
  /** Internal test seam; no UI/network input. */
  stopTimeoutMs?: number;
}
interface ConnectionRun {
  cancelled: boolean;
  child?: OwnedConnectorChild;
  timer?: ReturnType<typeof setTimeout>;
  stop?: Promise<void>;
  signalling?: Promise<void>;
  proofLost?: boolean;
  ready: Promise<void>;
  stopped?: PublicConnectorStatus["reason"];
}

export class AlinkPublicConnector {
  private current?: ConnectionRun;
  private generation = 0;
  private statusValue: PublicConnectorStatus;

  constructor(private readonly options?: ConnectorOptions) {
    if (options?.stopTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.stopTimeoutMs) || options.stopTimeoutMs < 1 || options.stopTimeoutMs > 30_000))
      throw new RangeError("Invalid stop confirmation budget.");
    this.statusValue = Object.freeze({ phase: options ? "idle" : "unsupported", publicReady: false });
  }

  status(): PublicConnectorStatus { return this.statusValue; }

  async connect(request: unknown): Promise<PublicConnectorStatus> {
    if (!this.options || this.current) return this.status();
    const run: ConnectionRun = { cancelled: false, ready: Promise.resolve() };
    this.current = run;
    this.set("starting");
    run.ready = this.start(run, request, this.options);
    await run.ready;
    return this.status();
  }

  async disconnect(): Promise<PublicConnectorStatus> {
    const run = this.current;
    if (!run) {
      if (this.options) this.set("idle");
      return this.status();
    }
    run.cancelled = true;
    if (run.timer) clearTimeout(run.timer);
    // One bounded attempt for concurrent requests. Even if the caller times out
    // during validation/spawn, late completion still observes cancelled and
    // the continuation below stops the newly owned child.
    if (!run.stop) {
      this.set("stopping");
      const shutdown = run.ready.then(() => this.stopOwned(run));
      const attempt = withDeadline(shutdown, this.options!.stopTimeoutMs ?? 3000)
        .catch(() => { if (this.current === run) this.set("failed", "stop-unconfirmed"); });
      run.stop = attempt;
      // Timeout only bounds the caller. Keep the original shutdown obligation
      // alive and shared: repeated clicks must not queue additional signals
      // or Promise reactions indefinitely. A real adapter failure may retry.
      void shutdown.catch(async () => {
        await attempt;
        if (run.stop === attempt) run.stop = undefined;
      });
    }
    await run.stop;
    return this.status();
  }

  private async start(run: ConnectionRun, request: unknown, options: ConnectorOptions): Promise<void> {
    let lease: PublicConnectorLease;
    const clock = options.now ?? Date.now;
    try {
      lease = await options.validateLease(request);
      const remaining = lease.expiresAt - clock();
      if (lease.version !== 1 || lease.deviceId !== options.deviceId || lease.gateway !== "local-mcp-gateway" ||
        !Number.isSafeInteger(lease.generation) || lease.generation <= this.generation ||
        !Number.isSafeInteger(lease.expiresAt) || remaining <= 0 || remaining > 60 * 60 * 1000 ||
        lease.publicHost !== options.expectedPublicHost || !validHost(lease.publicHost) ||
        !validConnectorToken(lease.token)) {
        throw new Error("Invalid connector lease.");
      }
    } catch {
      this.finish(run, run.cancelled ? "idle" : "failed", run.cancelled ? undefined : "invalid-lease");
      return;
    }
    if (run.cancelled) { this.finish(run, "idle"); return; }
    this.generation = lease.generation;
    try {
      const remaining = lease.expiresAt - clock();
      run.timer = setTimeout(() => {
        if (this.current !== run) return;
        run.stopped = "lease-expired";
        void this.disconnect();
      }, Math.max(0, remaining));
      run.timer.unref?.();
      const child = await options.startOwned(lease);
      run.child = child;
      const exited = () => this.finish(run, run.cancelled && !run.stopped ? "idle" : "failed",
        run.cancelled ? run.stopped : "exited");
      void child.closed.then(exited, () => {
        if (this.current !== run) return;
        // Loss of monitoring cannot prove exit. Request shutdown immediately
        // on the same owned handle instead of leaving it running until expiry.
        run.proofLost = true;
        void this.disconnect();
        this.set("failed", "stop-unconfirmed");
      });
      if (clock() >= lease.expiresAt) {
        run.cancelled = true;
        run.stopped = "lease-expired";
      }
      if (run.cancelled) { void this.disconnect(); }
      else if (this.current === run) this.set("running");
    } catch {
      // Do not return subprocess errors, which may contain sensitive data.
      this.finish(run, run.cancelled && !run.stopped ? "idle" : "failed",
        run.cancelled ? run.stopped : "start-failed");
    }
  }

  private async stopOwned(run: ConnectionRun): Promise<void> {
    if (this.current !== run) return;
    if (!run.child) { this.finish(run, run.stopped ? "failed" : "idle", run.stopped); return; }
    const child = run.child;
    // A successful shutdown signal is sticky (even if exit proof was lost).
    // Retry only after a genuine signal failure, always on the same handle.
    if (!run.signalling) {
      const signal = Promise.resolve().then(() => child.stop()).catch(error => {
        if (run.signalling === signal) run.signalling = undefined;
        throw error;
      });
      run.signalling = signal;
    }
    // A rejected signal is actionable and can be retried on the same handle.
    // A fulfilled signal only says the request was sent. Only closed's
    // fulfillment releases ownership (in the observer registered by start).
    if (run.proofLost) {
      await run.signalling;
      if (this.current === run) this.set("failed", "stop-unconfirmed");
    } else {
      await Promise.race([child.closed, run.signalling.then(() => child.closed)]);
    }
  }

  private finish(run: ConnectionRun, phase: PublicConnectorPhase, reason?: PublicConnectorStatus["reason"]): void {
    if (this.current !== run) return;
    if (run.timer) clearTimeout(run.timer);
    this.current = undefined;
    this.set(phase, reason);
  }

  private set(phase: PublicConnectorPhase, reason?: PublicConnectorStatus["reason"]): void {
    this.statusValue = Object.freeze({ phase, publicReady: false, ...(reason ? { reason } : {}) });
  }
}

function withDeadline<T>(operation: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Stop not confirmed.")), ms);
    operation.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function validHost(host: string): boolean {
  return host.length <= 253 && host.split(".").length > 1 && !/^[0-9.]+$/.test(host) &&
    host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function validConnectorToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9+/_=-]{16,16384}$/.test(value);
}

/** A plan for the future OS-owned child adapter. Caller supplies an Alink-owned
 * private directory and explicit empty config; no existing cloudflared config is read.
 * The prototype does not invoke the plan or start any public/terminal listener. */
export function isolatedCloudflaredStartPlan(token: string, privateDirectory: string,
  previous: NodeJS.ProcessEnv = process.env) {
  if (!isAbsolute(privateDirectory) || !validConnectorToken(token)) throw new Error("Invalid native connector plan.");
  const configFile = join(privateDirectory, "connector.yml");
  const env: NodeJS.ProcessEnv = { HOME: privateDirectory, USERPROFILE: privateDirectory,
    APPDATA: privateDirectory, LOCALAPPDATA: privateDirectory, TMPDIR: privateDirectory,
    TEMP: privateDirectory, TMP: privateDirectory, TUNNEL_TOKEN: token };
  // Do not inherit another service's Tunnel settings, proxy credentials, or provider env.
  for (const name of ["SystemRoot", "WINDIR", "LANG"]) {
    if (previous[name] !== undefined) env[name] = previous[name];
  }
  return { env, args: ["tunnel", "--config", configFile, "--no-autoupdate",
    "--metrics", "127.0.0.1:0", "run"] };
}
