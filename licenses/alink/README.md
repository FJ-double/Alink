# Supplemental third-party license evidence

This folder supplements, not replaces, the notices shipped in each actual dependency package. The Windows offline candidate preserves the package files and the Node runtime license. A Node-required archive does not redistribute dependency binaries or a Node runtime; its frozen lockfile describes what users install themselves.

| Package | Evidence | Boundary |
| --- | --- | --- |
| drizzle-orm 0.45.2 | [Release LICENSE](https://github.com/drizzle-team/drizzle-orm/blob/273c78071d4841b497f5144734b38294df7ec64b/LICENSE), SHA-256 c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4 | Exact upstream Apache-2.0 text; the identical text was found in the installed @opentelemetry/api package. |
| saxes 5.0.1 | [Release LICENSE](https://github.com/lddubeau/saxes/blob/v5.0.1/LICENSE), Git blob 187f3ba399862022f4e670b2a3a1dbc6d7e6a800 | Exact upstream ISC text. |
| buffers 0.1.1 | [Debian 0.1.1-5 copyright](https://sources.debian.org/data/main/n/node-buffers/0.1.1-5/debian/copyright) | MIT/Expat evidence from later upstream package metadata; original npm 0.1.1 manifest has no license declaration. Preserve Debian's qualification; not an original npm license file. |
| chainsaw 0.1.0 | [Debian 0.1.0-4 copyright](https://sources.debian.org/data/main/n/node-chainsaw/0.1.0-4/debian/copyright) | npm manifest declares MIT/X11; Debian supplies attribution and Expat text, with qualified ownership statement. |
| binary 0.3.0 | npm package manifest and README declare MIT, author James Halliday | No original copyright/license text obtained. Unresolved binary redistribution gate; do not fabricate an upstream notice. |
| isarray 1.0.0 | Actual installed README.md contains the MIT license and Julian Gruber copyright | README is retained in all installed copies. |
| @koromix/koffi-win32-x64 3.2.1 | Same-version koffi/LICENSE.txt, package metadata and retained vendor notices | Platform package belongs to Koffi; native third-party attribution still requires release review. |

The Debian copyright records are preserved verbatim, including qualifications and Debian packaging notices. These are evidence for review, not a new license grant. Source and binary redistribution require separate acceptance; a clean dependency vulnerability scan is not a license clearance.

The current lockfile overrides ExcelJS's unzipper to 0.12.5. The actual Windows 443b010 package inventory contains no binary, buffers or chainsaw package; their rows above are historical review evidence and no longer redistribution blockers for that inventory. That 443b010 inventory also had four packages without separate notice files: Koffi's platform binary, drizzle-orm, isarray and saxes. Their corresponding texts or parent/README notices are retained; native redistribution terms still require review.
