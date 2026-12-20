# Unified feed index (Task 4, operator applied)

## Reader text for desktop searches

Apply [0004_reader_body.sql](0004_reader_body.sql) explicitly after the original feed index. Test on a restored copy first. This migration creates a separate cache for extracted HTML text and three triggers. It does not replace the original body, alter the legacy email table or copy attachments. The extracted text is private mail data. Include the cache in access controls, capacity estimates and protected backups. The description below about an index containing no body refers only to 0001.

Back up and restore-check D1, Worker, assets, SQLite and attachments before any rollout. Verify available space and provider limits. Deploy the compatible sync service first, then apply 0004 and switch the Worker and web assets. Confirm signed body search returns `bodySearch=reader-v1` from the sync service. An older service cannot confirm these semantics, so the new gateway treats those results as unavailable. During rollout keep the existing invitation and owner restrictions.

Only HTML bodies need a cache entry. For each permitted account, use the unified search form with a non-sensitive test term and the body field. A request fills up to 24 local rows, targeting 256 KiB per batch with the first row allowed to exceed that target. The external database fills up to 64 rows and stops after crossing 512 KiB. A pending batch returns `BODY_INDEX_PENDING` without a cursor. The page tries again up to four times while visible. Use “继续查找” to continue a large backfill. Verify counts and stale-content invalidation with synthetic data. Never log cache text or search terms.

To roll back, return to the previous compatible Worker and assets before reverting the service. Keep the latest original mail and sync state. The cache can remain during rollback. To retire it after traffic has switched, remove only the three triggers `reader_insert_v1`, `reader_update_v1`, `reader_delete_v1` and then the table `unified_reader_v1`. Reapplying the migration recreates an empty cache. Do not drop the original feed or mail tables.

## Original feed index

`0001_unified_feed.sql` is additive and idempotent on the existing initialized D1 schema. It does not replace a database, alter original tables, renumber IDs, contain credentials, or run automatically in Worker startup/requests. Back up the existing database before the later Task 7 rollout. Apply this exact SQL using the operator's authenticated D1 migration procedure to the intended database only. Local tests apply it solely to an isolated Miniflare database.

The three auxiliary tables contain a backfill watermark/readiness flag, dirty email IDs with random generation stamps, and email ID/source ref/UTC milliseconds. No body, attachment, password or token is copied. Insert/update/delete triggers cover every SQL writer, including existing ingest, deletion, restoration and account moves. Feed reads still join authoritative email and account ownership, soft deletion and message type; the index cannot grant tenant access.

After applying SQL, authenticated `GET /api/unified/messages?source=cloud-mail&limit=1` advances at most 200 original IDs and processes at most 200 dirty IDs per call. Repeat bounded calls until HTTP 200. During backfill or concurrent pending changes, HTTP 503 contains `error.code=LOCAL_INDEX_NOT_READY`, without a completed cursor. Calls are resumable and idempotent; random generation stamps prevent a stale concurrent backfill worker from deleting a newly queued change. Never treat a 503 as an empty mailbox. The original `/api/email/*` and other local routes continue working without this index or the sync service. Large historical initialization and D1 production limits must be measured before rollout.

For status, inspect `SELECT * FROM unified_feed_state` and `SELECT COUNT(*) FROM unified_feed_queue` through operator tooling. Do not manually mark the index ready or discard pending IDs to force a green status. Invalid legacy timestamp data must be repaired under a separate reviewed data procedure; it is not silently omitted.

Rollback first switches the UI/Worker to the original local feed. Then execute only:

```sql
DROP TRIGGER IF EXISTS unified_feed_insert;
DROP TRIGGER IF EXISTS unified_feed_update;
DROP TRIGGER IF EXISTS unified_feed_delete;
DROP TABLE IF EXISTS unified_feed_index;
DROP TABLE IF EXISTS unified_feed_queue;
DROP TABLE IF EXISTS unified_feed_state;
```

Dropping the auxiliary index table also drops its ordering index. Original messages/accounts/users and all legacy schema remain intact. A later reapplication starts a fresh bounded backfill. This procedure has not been run against production.

## Atomic public registration admission (Task 4 review fix 1)

Apply `0002_registration_admission.sql` explicitly through the operator's authenticated D1 procedure after the same backup checks. It adds one empty `registration_admission_guard` table with a CHECK constraint and is idempotent. It contains no user data, credentials or retained admission rows; it does not alter original tables/indexes. No Worker request executes DDL. Existing single-user registration continues without it. Public `/api/public/addUser` returns legacy HTTP 200 with business `code:503` and `error.code=REGISTRATION_NOT_READY` until the table exists; this is not a successful or partial creation.

The complete list is validated before writes. Its one D1 `batch` first checks aggregate invitation uses grouped by authoritative invitation primary key (including case-varied codes), remaining count and expiry. Valid admission inserts no guard row; failed admission attempts a forbidden value and the CHECK aborts the whole transaction. All real user/account inserts, creation metadata and exact invite decrements share that transaction. Unique email constraints or account insertion errors roll back the complete list. Queries use fewer than 100 bindings per statement; the legacy list bound remains 100 rows. There is no dummy user, compensating deletion, per-row transaction or manual BEGIN/COMMIT.

Validation preloads invitation/account/role-name contexts and the resolved roles in two read batches, preserving SQL collation, deleted-account checks and default-role fallback. Together with the guard readiness read and atomic write batch, a 100-row request with distinct role names and invitation codes uses four D1 binding invocations, within the Free request limit of 50. Each batch member retains its own bounded parameters; this does not require a paid tier. The final transaction rechecks invitation count and expiry, so preloading does not weaken concurrent admission.

Rollback: stop using the public bulk endpoint, then apply only `DROP TABLE IF EXISTS registration_admission_guard;`. This leaves original users/accounts/invitations and the separate unified-feed index unchanged. The bulk endpoint then reports readiness failure until the additive migration is reapplied. No production migration or rollback was performed by this task.

## External mailbox suspension

Apply [0003_owner_sync.sql](0003_owner_sync.sql) to the initialized D1 database only after backing up the site and sync service and validating a restore. Deploy the sync service with support for signed `POST /v1/owner/state` before enabling the new Worker. Confirm that the existing scheduled handler runs. Keep the pilot owner list in place.

The migration adds a table, an index and two triggers. A site ban, soft deletion, permanent deletion or restoration updates the desired state in the same database transaction. The table retains one revision per affected user, including users removed permanently. It holds no email, password or access token. Existing banned and soft-deleted users are queued on first application. Users permanently removed before the migration have no D1 row to backfill. Reconcile historical orphaned owners separately against an authorized inventory before expanding access.

The Worker attempts delivery immediately. Requests time out after four seconds. A timeout may leave the external service collecting mail even though the site blocks sign-in. User management shows unconfirmed changes and offers a retry to users with status-management permission. Each scheduled invocation or manual retry handles up to five eligible changes. A request body cannot override a queued user or decision. Replaying the same revision is safe. A stale receipt cannot clear a newer change.

Check an isolated account with one active and one manually paused mailbox. Disable the site account while the sync gateway is unreachable, verify the pending notice, then restore the gateway and retry. Confirm the signed service rejects the disabled account, including after restart. Re-enable it and check that the manually paused mailbox remains paused. Historical content and credentials stay in the sync store. Removing external data requires a separate authorized action.

Rollback must preserve the D1 queue and SQLite owner state. The compatible service records each affected mailbox's prior state in `owner_paused_accounts` and writes `paused` for older schedulers. Only a compatible service can process the signed restoration and undo those system pauses. A suspension still pending in D1 may not have reached the service. Reconcile that queue before downgrading and keep the compatible service while rolling back the UI if any decision is unconfirmed. Never truncate revision records or restore a stale database over newer mail. After a restore, compare the two stores and revalidate pending changes before enabling background collection.
