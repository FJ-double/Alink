// Deliberately isolated controller adapter. No paths/arguments/env are derived from a lease.
import { spawn } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import { createInterface } from "node:readline";

function deferred() {
  let resolve, reject;
  const promise = new Promise((a,b) => { resolve=a; reject=b; });
  void promise.catch(() => {});
  return {promise,resolve,reject};
}

export async function startInertWindowsJob(executable) {
  if (process.platform !== "win32" || !isAbsolute(executable) || !/^[A-Za-z]:[\\/]/.test(executable))
    throw new Error("Windows experiment requires an explicit absolute lab helper path.");
  // This path is supplied by the lab harness, never by the controller lease. The helper
  // accepts only this fixed mode and creates/binds its own native descendants atomically.
  const proc=spawn(executable, ["--adapter-fixture"], {
    cwd:dirname(executable),windowsHide:true,shell:false,stdio:["pipe","pipe","ignore"],
    env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR},
  });
  const ready=deferred(), stopped=deferred(), closed=deferred();
  const trace=[];
  let startup=false,proof=false,processStarted=false,asked=false,invalid=false;
  proc.on("spawn", () => { processStarted=true; });
  proc.stdin.on("error", () => { if (asked) stopped.reject(new Error("Owned STOP pipe unavailable.")); });
  createInterface({input:proc.stdout,crlfDelay:Infinity}).on("line", line => {
    if (line==="READY"&&!startup&&!proof) { startup=true;trace.push(line);ready.resolve("ready"); }
    else if (line==="STOP-ACCEPTED"&&startup&&asked&&!proof&&!trace.includes(line)) {
      trace.push(line);stopped.resolve();
    } else if (line==="CLOSED"&&startup&&!proof) { proof=true;trace.push(line); }
    else invalid=true;
  });
  proc.on("error", () => { if (!processStarted) ready.resolve("no-launch"); });
  proc.on("close", (code,signal) => {
    if(proof&&!invalid&&code===0&&signal===null) {
      closed.resolve({proof:"private Job active count zero and exact fixture wait handles", trace:[...trace]});
      if (asked) stopped.resolve(); // Positive close may beat the control request.
    } else {
      closed.reject(new Error("Owned Job end not confirmed."));
      stopped.reject(new Error("Owned STOP not confirmed."));
    }
    ready.resolve(processStarted?"uncertain":"no-launch");
  });
  const handle={
    closed:closed.promise,
    stop() {
      if(!asked) {
        asked=true;
        if(proof) void closed.promise.then(stopped.resolve,stopped.reject);
        else if(proc.stdin.writable) proc.stdin.write("STOP\n");
        else stopped.reject(new Error("Owned STOP pipe unavailable."));
      }
      return stopped.promise;
    },
  };
  const timeout=setTimeout(() => {
    if (startup) return;
    // Bound startup without releasing a possibly still-owned generation. EOF asks this
    // exact helper to clean up; missing acknowledgement is deliberately quarantined.
    proc.stdin.end();
    closed.reject(new Error("Windows ownership proof unavailable on startup."));
    ready.resolve("uncertain");
  },11000);
  try {
    const state=await ready.promise;
    if (state==="no-launch") throw new Error("Windows experiment helper did not launch.");
    // Never throw when a helper may already own a Job. A rejected closed promise holds
    // controller ownership, instead of allowing a conflicting second process.
    return handle;
  } finally { clearTimeout(timeout); }
}
