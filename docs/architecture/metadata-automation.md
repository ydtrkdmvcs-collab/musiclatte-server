# Metadata automation

Automation is opt-in. The default installation does not issue personal access tokens. Existing cookie and legacy bearer sessions keep their transport and CSRF behavior.

## Configuration

Set `AUTOMATION_ENABLED=true` and `AUTOMATION_CONFIG_PATH` to an absolute path to an operator-owned JSON file with no group/other permissions. Metadata must already be enabled with its validated policy. Example values below are synthetic deployment choices, not retention guarantees:

```json
{ "schemaVersion": 1, "maxTokenAgeMs": 2592000000 }
```

The configuration file and credentials stay outside Git and Docker build contexts. The supplied name `automation-config.json` is ignored by both. Never pass credentials through URLs, source fixtures, command output or logs.

## Token API

- `POST /api/v1/access-tokens`: existing session only; JSON `{name,scopes,libraryIds,expiresAt}`. Returns 201 `{schemaVersion:1,token,accessToken}` with `Cache-Control: no-store`. The original secret is returned only here. There is no issuance replay that returns a prior secret.
- `GET /api/v1/access-tokens?limit=25&cursor=...`: current owner only; returns metadata, total and authenticated next cursor. Limit is 1–100. Revoked/expired entries remain visible for audit. Tampered or cross-owner cursors return 400.
- `DELETE /api/v1/access-tokens/:id`: owner only; returns 204, including repeated revocation. Other owners receive 404. Browser mutations require exact Origin, web client intent, JSON and session-bound CSRF. Native bearer DELETE may omit its body.

The shipped deployment example permits expiry choices up to 30 days; the settings UI offers 1 hour,
1 day, 7 days, and 30 days without exceeding the deployed `maxTokenAgeMs` policy.

Name is trimmed and restricted to 1–120 code points without controls. Scopes are `metadata:read`,
`metadata:write`, `lyrics:write`, `curation:write`, `media:organize`, and `collections:read`; every
write requires read, lyrics also requires metadata write, organization requires both metadata read
and write, and collection reads require metadata read. `collections:read` is reserved for the
PAT-only metadata organization selection API and does not make ordinary favorites or playlist
routes accept PATs. Scope and library arrays must be nonempty and unique. Requests never silently
gain scopes, so existing tokens keep their stored scope sets. Expiry is greater than server time and
within configured max age.

Issuance intersects the current canonical upstream account, configured metadata editor allowlist and actually accessible upstream music folders. An upstream folder list or admin label alone does not grant edit permissions. A PAT can only narrow these libraries/scopes further.

If the creation response is lost, list token IDs/names/timestamps, revoke the uncertain token ID, and issue a replacement. The secret cannot be redisplayed. Server authentication and errors omit raw request bodies, URLs and upstream errors.

## Authentication boundary

Only the exact `mlpat_` prefix selects the separate PAT verifier. Routes reach it through the shared entrance (`withMetadataPrincipal`, or `withAccessToken` where only a PAT is accepted; see `auth-api.md` for its order of checks); they do not fabricate a session. Every PAT verification rechecks current upstream identity and library access plus stored expiry, revocation and policy revision before/after network I/O. Wrong identity/authentication invalidates the PAT (401), insufficient permission returns 403, and transient upstream failure returns 503 without revocation.

S01 exposes token management only. P4 metadata routes still reject PATs until S02's adapter exists; curation is not advertised. Session, scan, imports, playlists and restoration do not accept PAT authentication. Cookie+Authorization and duplicate credentials are rejected. A `token` query parameter is answered with 400 `invalid_request`.

Web logout does not revoke independently issued PATs. Global authorization-policy invalidation revokes both session and PAT credentials. Offline restore follows the user's 2026-09-09 decision: retain the existing session restoration behavior, revoke restored PATs and rotate a separate automation credential epoch. S02 connects job-grant invalidation to that same restore boundary. Old automation cursors cannot be reused; audit metadata is retained.

`automation.tokens` is advertised only for the actual configured producer and current account permissions. `metadata.curation` and web client support remain disabled until their owner steps implement them. The curation capability field list is generated from the canonical metadata writer contract; it is not a separate token-writer allowlist.

## ID3-managed organization API (Phase 9)

Organization is a PAT-only producer. All endpoints require bearer authentication with
`metadata:read`, `metadata:write`, and `media:organize`; lyrics evidence additionally requires
`lyrics:write`. Cookie sessions, legacy bearer sessions, query-string tokens, mixed credentials,
and ordinary playlist/favorite routes do not inherit this permission.

- `GET /api/v1/metadata-organization/candidates?title=...&libraryId=...&limit=...` performs a
  bounded title lookup in the token's current library intersection. It returns only track,
  library, title/artist/album, current revision, and optional import source ID; multiple matches
  remain caller-visible for explicit selection.
- `POST /api/v1/metadata-organization/previews` takes one track/revision and
  `id3-managed-v1`. It reads current tags and returns the server-derived current/target keys plus
  ready, no-op, or a typed path error. It does not create an organization job or move a file. It
  answers 404 when gonic no longer knows the track or its file is missing, and 409 when the revision
  or path differs, when the file is over the size limit, or when gonic still shows other values than
  a saved edit. An edit that waits only for its album is not refused. It answers 422 when the
  revision matches but the file could not be read as audio, and 503 when the music root was replaced since startup or the file helper gave no
  answer, because neither says anything about the file.
- `POST /api/v1/metadata-organization-jobs` requires one succeeded metadata job from the same PAT,
  one stable operation ID, and 1–8 HTTPS evidence entries. Evidence contains only source kind,
  URL, and supported field names; claimed fields must agree with the changed or present result.
- `POST /api/v1/metadata-organization-no-op-jobs` accepts the same request only when a fresh plan
  proves that the current and policy-derived target keys are identical. It records a terminal
  succeeded audit item with identical old/new track IDs and never creates worker work, moves a
  file, scans Gonic, or mutates references.
- `GET /api/v1/metadata-organization-jobs/:id` returns only the submitting token's library-scoped
  stage, old/new opaque IDs, error code, and recovery owner. It omits paths, evidence, file/audio
  digests, upstream proof, and raw database rows.
- `POST /api/v1/metadata-organization-jobs/:id/retries` records an idempotent request only while
  the job is `recovery_required` with a durable next owner. It does not repeat succeeded work.

Submit replay checks the token-bound operation and exact request hash before current-path
inspection, so a response-loss retry returns the original job even after the worker has moved the
file. Revocation or expiry blocks new calls, while the already sealed immutable grant continues
only the previously accepted forward-recovery state machine. `metadata.organization` is supported
only when the account mapping is configured and is available only when the validated metadata
worker and organization runtime are ready.

## P4 principal adapter (S02)

Scoped PATs can read track metadata, their own frame/upload handles and their own admitted jobs. A read-only PAT receives `editable:false`; PATs never acquire restore authority. Cover upload additionally requires metadata write scope. Public PAT job submission remains disabled until the automation claim/write routes are implemented. Ordinary session routes and legacy metadata mutation payloads retain their behavior.

The account identity HMAC remains instance + canonical username. Token ID and scoped credential fingerprints separately bind frame handles, uploads, job history and replay. A token cannot read another token's or a legacy session's jobs even if both belong to the same account; sessions retain account-owned history.

Schema 16 rebuilds metadata items with mutually exclusive nullable session/token FKs, preserving the existing dependent FK graph and indexes. Accepted PAT file intents receive an AES-GCM grant bound to their immutable item/owner/library/binding/revision/patch/policy and automation epoch. Token revocation prevents new requests but does not expand or cancel that accepted intent. The real metadata worker uses the grant only to obtain its upstream proof, then rechecks canonical account, folders, current metadata permissions, file binding and path before publication. Session workers retain their original session verification path.

Definitive terminal jobs discard grant envelopes. Offline restore and global authorization-policy invalidation discard automation grants without deleting their audit actor or recovery ledger. Restore retains ordinary sessions as decided by the user. Restored/invalid grants cannot authorize a new publish; existing journal/recovery state remains available to the normal session recovery controls.

## Curation storage (S03)

Schema 017 stores review state separately from optional field evidence and immutable completion receipts. Schema 022 expands that state from the original five advertised fields to the writer's complete ordered field set: title, artist, album, albumArtist, trackNumber, year, genre, cover and lyrics. Existing state, receipt and event identities are copied unchanged; the four newly advertised optional fields start at `unknown`. Snapshot selection is frozen and credential-bound with explicit TTL/capacity errors. Offline restore preserves receipt history and ordinary sessions while rotating claim authority and marking file verification stale. These primitives are not HTTP mutation authorization; subsequent services must hold the common publication fence and verify current permissions/revision.

## Curation read API (S06)

Configured curation reads use `/api/v1/metadata-policy`, `/api/v1/tracks` and `/api/v1/tracks/:id/curation`. Policy is read-only `required-v1`; lists contain an `asOf` snapshot and coverage, not a live filesystem guarantee. `missingField=lyrics` equals `field=lyrics&fieldStatus=missing` and combines independently with `curationStatus=completed`. Supported filters are curationStatus, missingField or field/fieldStatus, format and libraryId. Limit defaults to 25, max 100. Opaque cursors bind the current credential, libraries and filter. A 409 snapshot_expired/snapshot_scope_changed requires a fresh list; 503 snapshot_capacity permits retry later. P4 metadata preview remains the source for fresh editable file values.

## Automation admission (S07–S08)

Curation claims are expiring reservations, independent of file fences and worker journals. Required review remains title and artist; album, albumArtist, trackNumber, year, genre, cover and lyrics are optional enrichment. Only lyrics retains the additional `lyrics:write` requirement. New automation writes use the existing metadata-jobs endpoint with a required claim/generation/purpose envelope and explicit dryRun. Dry-run is advisory; submit revalidates under shared file fences. Durable curation operation receipts associate claims, P4 jobs and partial admission outcomes. Only succeeded associated jobs advance an unchanged claim binding/revision baseline; all other file changes require fresh review. Metadata attempts can record only verified missing optional fields and never alter file tags or mark review complete.

A claim is the right to submit, not part of what was submitted. A submission is the same when its
operation ID and everything except claim ID and generation match; any other difference is 409. The
stored row still hashes the whole body, so the comparison restores the claim recorded with it. An
operation with an accepted job returns that job, including its partial admission results. An
operation whose targets were all rejected is judged again under the claim it now carries, whatever
the earlier reason. One limit remains: a rejection stored under a generation that its claim never
had cannot be restored for the comparison, so that operation stays 409 and needs a new ID. A submission under a claim ID the actor never held admits nothing and records
nothing, so a client that cannot get a claim can use it to look up its accepted job.

An accepted metadata job no longer depends on the user claim remaining live: its immutable grant and the existing worker/file fences own safe completion. Generic required-review clients retain the claim when they will call curation complete. The one-song ID3 organizer has no such follow-up on the same claim, so it releases the reservation immediately after admission and also cleans it up when submission fails. This preserves the ten-minute lease as a crash fallback without imposing it as the normal delay between required and optional passes.

## Explicit completion (S09)

POST track curation complete requires a live required-review claim and fresh file revision/policy. The API verifies actual MP3 title/artist, audio identity, current path/binding, authenticated index projection and unresolved jobs while holding the shared file fence. Receipt/state/replay are atomic. Completion consumes that target reservation; same operation retries return its original receipt. Reopen records a reason and preserves receipt history. Optional-only changes preserve the first receipt; no write automatically completes review. Typed curation error reasons distinguish missing required fields, revision/policy/identity conflicts, expired claims, pending/failed work and reflection delays. Runtime readiness controls availability separately from route support.

## S10 runtime and restored snapshots

The opt-in automation overlay supplies a strictly bounded `required-v1` policy and a private
shared fence volume to API/P4/P3 under the same UID/GID. Inventory runs as the final bounded
metadata scheduler turn, forwards cancellation and resumes durable checkpoints. Stale restored
inventory restarts discovery at the next eligible inventory batch. Inventory alone has a bounded
batch cooldown (60 seconds when omitted by compatible four-key or seven-key policies), so recover,
organization, file and reflection turns continue while curation waits. Durable source events are
consumed before full discovery work, and normal import/metadata/organization changes therefore wait
at most one cooldown. A ready generation starts an automatic full safety sweep only after the
configured interval, now bounded up to 30 days; an explicit stale request bypasses that interval but
not the batch cooldown. Nonzero batches log only processed/succeeded/retry/terminal counts and
duration. Capability availability includes actual worker health and inventory readiness. API keeps
read-only music and no worker backup/credential mounts.

The private inventory failure ledger keeps one history row per library, item kind, and opaque ID.
An item failure increments `failure_count` and reopens that row by clearing `resolved_at`; a later
successful item attempt resolves it in place. An error-free full generation also resolves historical
track or directory failures absent from that generation, in the same transaction that tombstones
absent tracks and marks the run ready. A generation with any queue error cannot prove absence and
does not bulk-resolve failures. Migration 032 applies the same evidence rule to existing history:
tombstoned tracks and items absent from a ready current generation become resolved without deleting
their diagnostic fields, while queued errors and discovering, partial, or error runs stay open.
Operational current-warning aggregates filter `resolved_at IS NULL`; history queries may include
both states.

For Phase 19 deployment, the existing seven-key private inventory object remains valid and defaults
the missing `batchCooldownMs` to 60,000 ms. Operators may deploy schema-aligned code first, validate
health, then atomically replace the owner-only policy with the eight-key example (batch 2, 30-second
budget, 60-second cooldown, 30-day sweep). API, import worker, and metadata worker must not run mixed
schema versions. Production deployment, private-policy mutation, and acceptance require separate
authorization and the matching backup/rollback procedure.

Completed backup artifacts are checkpointed and sealed in DELETE journal mode before verification
so read-only restoration does not depend on WAL shared-memory sidecars. Only the new snapshot is
changed. Restoration still preserves web/legacy sessions while invalidating automation credentials,
claims and cursors; fresh file/index validation is required before work resumes.

## Web consumers (S11–S12)

Settings uses session-owner-only `/api/v1/access-tokens/options` for the current selectable libraries,
scopes and configured maximum token age. The API rechecks permission at creation; the UI never derives
access from unrelated import configuration. One-time secrets remain in component memory and uncertain
issuance is resolved through metadata inspection/revocation, without an automatic creation retry.

The Music area links to `/music/curation`. Frozen list counts/pagination and current detail are explicitly
distinct; required review completion coexists with optional missing/unavailable fields. Existing metadata
editor and change-feed consumers update current curation state. Scope/identity/filter changes discard
obsolete responses, and a 409 cursor boundary restarts the list. Existing playback provider identity and
selection ownership remain unchanged. Source-only browser fixtures are excluded from production builds.
