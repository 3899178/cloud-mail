# IMAP attachment recovery · 2026-12-12

Run from `services/mail-sync` using local loopback TLS fixtures.

```sh
node --test --test-timeout=22000 tests/protocol/download-recovery.test.mjs
npm test
```

An IMAP server can return a short partial response and end a FETCH successfully. Before the fix the account reported `active` for this truncated message. The adapter now compares streamed raw bytes against the inventory size, falling back to the size supplied on download. A mismatch fails the sync before the engine commits the message. When both sizes are unavailable a clean early EOF remains undetectable by this check. Equal lengths do not guarantee integrity against same-length corruption.

The fixture interrupts the second 64 KiB window. Three cases passed independently.

| Case | Expected length available from | Observed result |
| --- | --- | --- |
| TLS connection dropped | Inventory and download | Error, retry successful |
| Only 1,024 bytes in second window | Download only | Error, retry successful |
| Only 1,024 bytes in second window | Inventory only | Error, retry successful |

Each failure left the Inbox checkpoint unchanged, with no visible message or remaining attachment files. The next sweep recovered the original text and all 196,615 decoded attachment bytes. A repeat sweep retained one copy. Removal at the simulated source emptied both the message list and the attachment directory.

Windows service suite ran 147 tests, with 146 passing, zero failures and one file symlink test skipped for insufficient privileges. Real provider interruption, Linux isolation and production rollout require separate verification.

The [50-account Windows simulation](imap-local-capacity-2026-12-12.md) also passed with the new adapter. Run `node --max-old-space-size=96 --test --test-reporter=spec tests/imap-capacity.mjs`. The 500,000-row baseline took 139.137 s, the 100-message burst 35.231 s, restart 18.006 s, move and read 21.692 s and source deletion 24.313 s. Peak RSS observed at phase boundaries was 294,232 KiB across both endpoints. The burst still exceeded the nominal 30-second interval.
