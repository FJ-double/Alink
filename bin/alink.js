#!/usr/bin/env node
import { runEntrypoint } from "./run-entrypoint.js";
await runEntrypoint("../src/alink-cli.ts", "../dist/alink-cli.js");
