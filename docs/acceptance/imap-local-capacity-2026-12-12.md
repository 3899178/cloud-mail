# Local TLS IMAP capacity check, 2026-12-12

Run from the repository root with the service dependencies installed and Node 24.18.0.

~~~sh
node --max-old-space-size=96 --test --test-reporter=spec services/mail-sync/tests/imap-capacity.mjs
~~~

The test creates an isolated SQLite database and five loopback TLS IMAP servers. Each simulated user has ten accounts on one server. Accounts within that user see the same synthetic upstream mailbox. Across users the subjects and bodies differ, while UID ranges overlap. No real accounts or external hosts participate. The test uses the service scheduler, IMAP client, MIME parser, message storage and attachment storage. It advances the scheduler clock by 30,001 ms per cycle and measures actual elapsed time separately.

## Earlier five-stage run

| Stage | TLS connections opened | Envelope rows returned | Wall time |
| --- | ---: | ---: | ---: |
| Initial inventory | 50 | 500,000 | 141.390 s |
| Two new messages per account | 50 | 100 | 34.726 s |
| Reopen SQLite and reconnect | 50 | 0 | 17.920 s |
| Move and mark read | 50 | 50 | 21.991 s |
| Source removal | 50 | 0 | 23.813 s |

The first sweep retained 10,000 catalog entries per account without importing old message bodies. The next sweep included new Inbox and Archive messages with old dates, while excluding Junk, Trash, Sent and Drafts. For all 100 messages the test verified the owner-specific body, four attachment bytes and denial of another tenant's message and attachment access. Reopening the store preserved counts and archive attachment IDs. Moving to Rules retained each reference and attachment ID, and propagated the read flag. Removing those messages made their old message and attachment references inaccessible while retaining one Inbox message per account.

The test passed in 243.969 s including setup and assertions. The largest process peak RSS reported at the five stage boundaries was 293,144 KiB. This Windows process included both endpoints and used a 96 MiB V8 old-space limit. The 100-message burst exceeded the nominal 30-second polling period. These measurements do not establish a real delivery latency guarantee or Linux cgroup headroom.

The separate Linux workload still needs its exact image, mixed IMAP and Proton providers, 320 MiB cgroup and no additional swap. The earlier run did not verify physical attachment cleanup. Live AWS resource and provider acceptance and network interruption during a transfer require separate evidence. This test exercises an orderly service restart.

The synthetic IMAP server now parses the FETCH sequence set once per command. A 512-row sparse UID download read 2,049 UID properties, down from 264,193, with identical MIME bytes. The ordinary service suite passed 143 tests and skipped the Windows file-symlink test due to missing privileges.

## Overlapping polls with the scheduler from a1a6217

The command above now includes a sixth stage. A fresh service starts a poll with one eligible account. The test then resumes the other 49 accounts and starts another poll. Two promise gates control entry into the TLS client factory. After the first connection is released, a third scheduler tick lets the free worker process queued accounts while the second connection remains blocked. The scheduler clock is fixed during the overlap. This models a delayed reconnect before the TLS handshake.

| Stage | TLS connections opened | Envelope rows returned | Wall time |
| --- | ---: | ---: | ---: |
| Initial inventory | 50 | 500,000 | 126.341 s |
| Two new messages per account | 50 | 100 | 29.577 s |
| Reopen SQLite and reconnect | 50 | 0 | 14.511 s |
| Move and mark read | 50 | 50 | 18.343 s |
| Source removal | 50 | 0 | 18.670 s |
| Overlapping polls, including final assertions | 50 | 50 | 26.488 s |

Before releasing the delayed reconnect, the test verified 49 TLS connections, 49 new envelope rows and one matching delivery to each eligible account in 25.424 s. The delayed account was still connecting with zero matching deliveries. After release, each of the 50 accounts had exactly one new message plus its retained Inbox message. The test checked each new body, attachment bytes and on-disk attachment inventory. The removal stage also verified that the deleted attachment file was gone, the retained file was readable and no cleanup job remained pending.

The test case passed in 238.789 s. The process peak reached 294,636 KiB including the simulated providers. The 100-message phase was only 423 ms under the nominal polling interval in this run. Run-to-run variation and the manual scheduler clock preclude a delivery guarantee. Linux memory enforcement, actual provider latency and sustained 50-account operation on AWS remain unverified.
