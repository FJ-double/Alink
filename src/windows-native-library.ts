import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export function loadWindowsLibrary(name: "kernel32.dll" | "ntdll.dll") {
  return (require("koffi") as typeof import("koffi")).load(name);
}
