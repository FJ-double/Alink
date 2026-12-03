# Alink third-party notices

This inventory describes the Windows x64 development candidate built from
`443b010` and the corresponding independent source preview reviewed on
2026-11-30. It is not a license grant for any third-party work.

Alink is derived from TaskQuay, a fork of DevSpace. The original MIT
copyright notice in LICENSE is retained. See NOTICE for attribution.
The source archive contains no bundled Node executable, native dependency
binary, installed Agent CLI, or private repository history.

## Actual direct production dependencies

Versions and licenses below were read from the 223-package installed
production dependency inventory, not inferred from package version ranges.

| Dependency | Version | Declared license |
| --- | --- | --- |
| @modelcontextprotocol/node | 2.1.2 | Apache-2.0 |
| @modelcontextprotocol/sdk | 1.32.2 | MIT |
| @modelcontextprotocol/server | 2.4.0 | Apache-2.0 |
| better-result | 2.10.0 | MIT |
| better-sqlite3 | 12.10.0 | MIT |
| cross-spawn | 7.0.6 | MIT |
| diff | 8.0.3 | BSD-3-Clause |
| exceljs | 4.4.0 | MIT |
| express | 5.2.1 | MIT |
| jsonc-parser | 3.3.1 | MIT |
| koffi | 3.2.1 | MIT |
| pdf-lib | 1.17.1 | MIT |
| pizzip | 3.3.0 | MIT OR GPL-3.0 |
| semver | 7.8.4 | ISC |
| unpdf | 1.8.1 | MIT |
| yaml | 2.9.0 | ISC |
| zod | 4.6.7 | MIT |

For dual-license dependencies offering MIT as an alternative, this
distribution relies on that offered MIT option; for rc the offered MIT
option is used. Combined MIT AND Zlib notices for pako are retained.
Dependency package files and their supplied notices are preserved in the
offline distribution. See app/license-inventory.json for the actual
transitive package inventory. See licenses/README.md for supplemental
version-specific notices and the historical review evidence.

## Native components in the Windows offline archive

* Node.js 24.20.0: the complete release license is included at runtime/LICENSE.
* better-sqlite3 12.10.0: its package LICENSE and bundled SQLite amalgamation
  are retained. The latter identifies SQLite 3.53.1; the SQLite project
  describes its deliverable core code as public domain
  (https://www.sqlite.org/copyright.html).
* Koffi 3.2.1 and @koromix/koffi-win32-x64 3.2.1: the native binary package
  declares MIT and is the same-version split package of Koffi. The main
  package retains LICENSE.txt, native source MIT headers, and the bundled
  node-addon-api and node-api-headers license texts. Upstream explains the
  split packaging at https://koffi.dev/migration and the MIT terms at
  https://koffi.dev/.

The inspected Node-only archive contains node.exe, koffi.node and
better_sqlite3.node as native executable files. This is an inventory and
notice review, not a reproducible third-party binary build or an independent
legal opinion.

Local hybrid packages also contain the Alink Go host. Its linked Go module
versions are listed in `licenses/go/inventory.json`. That directory preserves
the corresponding cached upstream notices and the Go toolchain notices.

Hybrid candidates built with the optional bundled mutation worker include
`licenses/mutation-worker/inventory.json` and the original notice files for
the JavaScript packages represented in that bundle. The SDK's prebuilt
AJV runtime continues to load from its installed npm package.

## Providers and distribution scope

Alink invokes separately installed Agent CLIs. No Codex, Claude Code,
Pi, OpenCode CLI binaries, SDKs, provider accounts or credentials are
distributed. Their separate licenses and service terms continue to apply.
Compatibility references do not imply affiliation or endorsement.

The current independent source and offline installer are development
candidates. Source publication and binary redistribution are distinct
decisions. Preserve all applicable licenses and attribution in every
distribution, inspect the exact release artifact, and do not publish
private configurations, credentials, databases or original Git history.
