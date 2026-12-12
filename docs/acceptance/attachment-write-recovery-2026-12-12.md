# Interrupted attachment writes and cleanup, 2026-12-12

The Windows regression test in `services/mail-sync/tests/core/files-limits.test.mjs` starts a separate Node process using a temporary SQLite database. The process writes the first attachment chunk and exits with code 29 before the next chunk. The pre-fix test found three files after recovery when only two should remain. A valid attachment and an unrelated UUID-shaped file share the directory with the partial file.

The service now records the exclusive file in `attachment_writes` before writing payload bytes. It removes that record and registers the complete attachment in one transaction. Each account cleans up interrupted writes before opening its provider connection. A failed cleanup rolls back the journal change. Paused accounts wait for a later sync or account removal. A crash between exclusive file creation and journal insertion can leave an empty file. Untracked files from earlier releases are left alone because their names cannot establish ownership.

The test verifies isolation from another owner, rejects a directory substituted for the file, then retries through the real sync engine with an offline provider. The partial file is gone before the connection attempt. A second cleanup preserves both remaining files, and the registered attachment still returns its original bytes.

## Verification

- `npm test` in `services/mail-sync` passed 151 tests. Windows lacked the privilege for one file symlink test.
- `node --test --test-reporter=spec deploy/tests/*.test.mjs` passed 46 tests. One Unix socket half-close test requires Linux.
- `npm run test:tenant-integration` in `mail-worker` passed both gateway scenarios with isolated synthetic data.

## Local TLS workload

Run `node --max-old-space-size=96 --test --test-reporter=spec tests/imap-capacity.mjs` in `services/mail-sync`. The run passed for five synthetic tenants and 50 accounts. After delivery and again after moving the Archive copy, each account directory contained exactly the two expected attachment IDs. After source deletion, each contained only the Inbox file. All 50 remaining files were readable and matched their expected bytes.

| Stage | Rows fetched | Seconds |
| --- | ---: | ---: |
| Baseline | 500,000 | 149.590 |
| Burst | 100 | 35.502 |
| Restart | 0 | 17.117 |
| Move and read | 50 | 20.951 |
| Delete at source | 0 | 23.098 |

Peak process RSS observed at the phase boundaries was 296,080 KiB for both TLS peers combined. The burst exceeded the nominal 30-second polling period. This run used Windows with concurrent local tests. Linux cgroup memory, real provider throughput and production cleanup still require separate verification.
