import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export interface PosixBootIdentity { machine: string; boot: string }
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = (value:string) => createHash("sha256").update(value.toLowerCase()).digest("hex");
let cached: PosixBootIdentity | undefined;
/** Kernel boot UUID, tied to the same physical/virtual host. No wall clock or PID inference. */
export function nativePosixBootIdentity(): PosixBootIdentity | undefined {
  if (cached) return cached;
  try {
    let machine:string, boot:string;
    if (process.platform==="linux") {
      machine=readFileSync("/etc/machine-id","utf8").trim();
      boot=readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim();
      if(!/^[a-f0-9]{32}$/i.test(machine)||/^0+$/.test(machine))return;
    } else if(process.platform==="darwin") {
      const result=spawnSync("/usr/sbin/ioreg",["-rd1","-c","IOPlatformExpertDevice"],{encoding:"utf8",timeout:3000});
      const session=spawnSync("/usr/sbin/sysctl",["-n","kern.bootsessionuuid"],{encoding:"utf8",timeout:3000});
      if(result.status!==0||session.status!==0)return;
      machine=/"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(result.stdout)?.[1]??"";
      boot=session.stdout.trim();
      if(!uuid.test(machine))return;
    } else return;
    if(!uuid.test(boot))return;
    cached={machine:hash(process.platform+":"+machine),boot:hash(boot)};
    return cached;
  } catch { return undefined; }
}

/** Inspect the group without signalling any process. ESRCH alone means absent. */
export function posixGroupAbsent(pid:number|undefined):boolean {
  if(!pid || !Number.isSafeInteger(pid) || pid<=1)return false;
  try{process.kill(-pid,0);return false;}
  catch(error){return (error as NodeJS.ErrnoException).code==="ESRCH";}
}
