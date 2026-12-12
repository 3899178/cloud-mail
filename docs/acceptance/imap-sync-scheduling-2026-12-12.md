# IMAP sync scheduling and catalog checks, 2026-12-12

## Functional evidence

A two-tenant regression test holds the first tenant's final attachment write open. With the old scheduling the other tenant timed out after three seconds. Now it finishes before the first write resumes. The first checkpoint remains unset during the hold. Both accounts eventually retain the original four bytes. Download and MIME parsing still share one slot and the reconnect limit remains two.

A sweep groups the previous catalog by folder and matches disappeared messages by fingerprint and admission status. A conflicting historical and admitted pair pauses synchronization until a stable identity resolves the ambiguity. The engine prepares validated catalog rows once before fetching any bodies. Only a successful final inventory check permits the engine to apply that snapshot. Tests cover the normalized 8 MiB limit, mutation of the original input, one-time application and failed-sweep recovery.

Deletion still rechecks the current catalog to preserve mail restored after a delayed sweep. With 10,000 historical entries and one admitted survivor, the SQLite query returns one ID to JavaScript. SQLite still examines the account's catalog.

## Reproduction

- In `services/mail-sync`, run `npm test` (156 passed, one Windows file symlink privilege skip).
- From the repository root, run `node --test --test-reporter=spec deploy/tests/*.test.mjs` (46 passed, one Linux socket half-close case skipped).
- In `mail-worker`, run `npm run test:tenant-integration` (both scenarios passed).
- In `services/mail-sync`, run `node --max-old-space-size=96 --test --test-reporter=spec tests/imap-capacity.mjs`. The fixture checks five synthetic tenants and 50 TLS mailboxes, including dated imports, isolation, attachment bytes and physical removal.

## Local observations

The baseline is [154e4be](attachment-write-recovery-2026-12-12.md). The intermediate run includes scheduling and catalog preparation changes. The final run also filters the deletion lookup in SQLite. Timings are seconds. Each column represents one Windows run under variable local load, including other tests during initial synchronization. Both TLS peers share a process.

| Phase | Baseline | Intermediate | Final |
| --- | ---: | ---: | ---: |
| Initial 500,000 rows | 149.590 | 153.908 | 184.374 |
| 100 new messages | 35.502 | 29.912 | 32.746 |
| Restart | 17.117 | 15.135 | 17.075 |
| Move and read | 20.951 | 18.829 | 20.959 |
| Source deletion | 23.098 | 32.913 | 19.800 |
| Peak process RSS at phase boundaries (KiB) | 296080 | 295396 | 295052 |

All three workloads passed. The final burst exceeded the nominal 30-second polling interval. Initial scanning was slower in both new runs and needs separate measurement under controlled load. These results do not establish a consistent speedup, Linux cgroup headroom, AWS capacity or real provider latency.
