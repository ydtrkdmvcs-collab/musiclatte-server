# Metadata reflection and reference integrity

The metadata worker calls `beforeWrite` to capture the authenticated account's visible ordered
playlist IDs/occurrences and target star state. It persists this private baseline before any
file transaction. After file_saved, the reflector validates the saved file digest, performs the
shared scan cycle, locates exactly one configured path and verifies the same song ID, account
references and standard projection. A successful file transaction alone is never `succeeded`.

Imports and metadata share `registration_cycle` ownership/cooldown through `scan-coordinator`.
`library-visibility` runs the scan and the lookup rounds for both; see
[gonic registration](gonic-registration.md#durable-cycle-and-exact-lookup).
The extracted exact-path lookup preserves P3 traversal and per-visibility-round caching. The
scan remains full-library; narrow path lookup is not a scoped scan. Current metadata generation,
scan owner, deadline and file digest are checked before completion. Stale ownership cannot
publish success or release another owner's scan lock.

The standard adapter now preserves optional `genre`. Projection evidence separates all verified
file fields from standard index fields and file-only albumArtist/lyrics. gonic's scalar artist
and genre projections can represent one of multiple file values; their full arrays are not
claimed as standard verification. Empty title falls back to the filename including extension.
gonic takes the year from the original release date (TORY, TDOR) when the file has one, so the year
is verified against that date. The date itself is read only and is not part of any response.
An absent artist or album is shown as `Unknown Artist` or `Unknown Album`, or as an album artist.
Both sides are trimmed and compared in Unicode NFC. Missing standard values do not count
as positive evidence. Mixed folder albums can report another track's album metadata and remain
`reflection_mismatch` when the current job changes that projection; the server does not retag or
move files to conceal that limitation. Completion compares only the standard projection fields
written by the current job, so a title-only edit is not held indefinitely by gonic's unrelated
`Unknown Album` fallback. Saved-file digest, exact song ID and account references remain mandatory
for every job, and any mismatch in a field that the job did change still blocks success.

When gonic itself refuses the stored credential, the edit ends as `recovery_required` with
`permission_changed`. An outage, or an HTTP error from a proxy, is retried. An edit that cannot ask
gonic before it touches the file goes back to `queued`, tries again every 30 seconds and ends as
`failed` a day after it was accepted. Permission is asked once more when the backup and the candidate
exist, and an outage in those seconds is handled the same way: the next attempt keeps the backup.

A changed song ID, ordered occurrence/star mismatch or missing baseline is `reference_conflict`.
The candidate ID is not made a new available MediaLink and no playlists, stars or aliases are
rewritten. Unreachable accounts are not treated as verified; inaccessible foreign-account state
is outside this evidence scope. Tests preserve duplicate occurrences [A,B,A].

Organization is the deliberate exception after an atomic rename has already changed the managed
path and gonic may issue a new song ID. It persists the same private reference shape before rename,
including playlist name and owner, then performs a separate checkpointed old-to-new migration only
after exact target registration and stable MediaLink rebound. Normal metadata reflection remains
read-only with respect to references.

Schema v10 adds bounded private reference/reflection evidence and a persisted reflection retry
deadline. A waiting reflector releases its file claim, allowing an authorized restore to run.
Recheck schedules only reflection, never another file write. An older job superseded by a known
saved edit/restore becomes a revision conflict; unrelated unknown bytes require manual recovery.
This distinction prevents an old pending reflector from treating the user's successful restore
as unexplained external corruption. Public change records contain IDs/revisions/field names,
not file paths, tag payloads, credentials or private reference snapshots.

Every schema-version-1 metadata change now also includes `identityResolution`. `unchanged` requires
equal old/new song IDs. For changed IDs, `replacement_pending` means a same-MediaLink organization
edge has rebound but not completed exact reference verification; `replacement_verified` requires a
unique succeeded edge chain from the original ID to the current ID; all other changed-ID cases are
`replacement_unresolved`. The independent `reflection` field is preserved, so an album-only
`reflection_mismatch` may validly coexist with a verified organization replacement. A
`reference_conflict` cannot coexist with `replacement_verified`.

The response remains additive `schemaVersion: 1`. Existing clients may ignore the new JSON key. A
new client reading an older server should derive a missing value as `unchanged` only when old and
new IDs match, otherwise as `replacement_unresolved`; only explicit `replacement_verified` permits
automatic changed-ID convergence. The web player follows such a change: the queue takes the new ID,
the sound goes on, and resuming or a broken stream continues at the same position under it. Snapshot and cursor delta use the same current MediaLink binding
and organization ledger projection. Organization job/item IDs, stages, paths, actor tokens,
evidence, and checkpoints are never serialized.

## Managed cover cache refresh (2026-09-08 correction)

The opt-in metadata Compose overlay now mounts a dedicated `metadata-gonic-covers` volume at
gonic `/cache/covers` and worker `/gonic-cover-cache`. The worker does not receive gonic's audio
cache, database or Docker socket. Existing `gonic-cache` contents remain intact; enabling this
overlay starts a separate derived-cover cache. Disabling the overlay exposes the prior cache
again, so do not expect that unmanaged cache to contain subsequent artwork edits.

`METADATA_GONIC_COVER_CACHE_ROOT` enables the adapter only for the runtime's already-enforced
pinned gonic0.22.0 profile. It validates a canonical writable directory disjoint from all music,
backup, upload and management roots. The Compose initializer requires matching metadata/gonic
UID and GID and refuses to change nonempty volume ownership. Equal IDs are now a requirement
of this managed overlay. The dedicated volume works on the verified Docker23.0.2/Compose2.17.2
host, without requiring newer volume-subpath support.

After scan completion, exact track lookup and account-reference checks, reflection rechecks
the file digest and lease before evicting only exact target track/cover/album ID entries across
known gonic sizes/formats. It never recursively removes directories or follows image symlinks.
The cache root inode/device is fenced; malformed IDs, replaced roots and unexpected entries
fail closed as reflection_unavailable. A concurrent LRU removal of the same file is harmless.
The usual requested cover endpoint is then decoded and compared; eviction alone cannot mark a
job succeeded. A concurrent upstream request can repopulate an older image, in which case the
normal mismatch/recheck path remains available. No resize parameter is changed to bypass cache.

Actual warmed32/64/300/600 song and album cover requests changed purple→green→purple, with
both edit and restore jobs succeeded and exact original whole-file hash restored. The web
revision image endpoint returned200/private,no-store and correct pixels, including a changed
request with a future If-Modified-Since header. Track identity and a raw206 Range request were
preserved. See `docs/verification/phase-4/acceptance/cover-cache-fix.md`.

Native application image caching is separate: this adapter does not change cover IDs or
upstream HTTP cache headers, or modify the iOS app. Device re-entry after the fix still requires
P4-UA-006/008 user observations; backend success is not final native acceptance.

## Baseline gonic v0.22.0 limitation without managed invalidation

The pinned handler [ServeGetCoverArt](https://github.com/sentriz/gonic/blob/v0.22.0/server/ctrlsubsonic/handlers_raw.go)
checks a disk cache keyed by cover ID, requested pixel size and format before rereading the MP3.
A scan does not make a warmed size observe the updated image. The
[cache ejector](https://github.com/sentriz/gonic/blob/v0.22.0/cache/cache.go) is size-based LRU,
not a revision-aware refresh guarantee. Browser cache busting alone cannot fix this server cache.

The actual isolated profile reproduced an exact cover-only mismatch at the already-requested
size. A previously unused size decoded the new embedded synthetic cover, diagnosing an upstream
cache limitation rather than a writer failure. This alternate size was diagnostic only; the
product does not change sizes to manufacture reflection success. The managed overlay above now
refreshes the actual cache entries; the observations below describe the earlier unmodified cache. Warmed-size mismatch remains
`reflecting` with `reflection_mismatch`, recheck and original restore. Restoring original bytes
also restored agreement with the warmed cover and preserved IDs/references/streams. Shared gonic
cache volumes were never deleted or altered by this implementation.

This is the Step 05 plan's explicit known-cache-mismatch path, not a claim that warmed native
covers update immediately. S06 capabilities/API and S08–S11 clients must preserve this honest
file-saved/index-mismatch distinction. The normal scalar/ID/reference/stream profile is verified;
blanket immediate cover-reflection support is not advertised. Native client caching remains a
separate concern. Clear tags/artwork can expose gonic folder/album fallback and are compared to
actual observations instead of being treated as automatic success.

Other primary evidence: [scanner](https://github.com/sentriz/gonic/blob/v0.22.0/scanner/scanner.go),
[tag projection](https://github.com/sentriz/gonic/blob/v0.22.0/server/ctrlsubsonic/spec/construct_by_tags.go),
[getSong](https://github.com/sentriz/gonic/blob/v0.22.0/server/ctrlsubsonic/handlers_common.go).
