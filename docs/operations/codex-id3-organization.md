# Codex ID3 organization

Use this operator client only after a user has selected one exact song and verified the proposed
metadata against permitted sources. It does not research or infer metadata.

## Private inputs

Store the PAT and manifest outside the repository. Both files must be regular, owner-owned, mode
`0600`, non-symlinks. The PAT file contains only the `mlpat_…` value. Issue it with
`metadata:read`, `metadata:write`, `media:organize`, plus `curation:write` for title/artist and
`lyrics:write` only when lyrics are actually written.

An operator PAT used for `scan-start` and `scan-status` must resolve to a currently verified
upstream administrator. A non-administrator ID3 PAT must fail closed on those commands.

Collection batches also require `collections:read`. Put the journal in a new absolute path inside
an owner-owned mode-`0700` directory outside the repository. The state file is created with
mode `0600`; state, temporary, lock, and parent symlinks are rejected.

The strict manifest accepts `schemaVersion`, `metadata`, `sourceEvidence`, and optional `cover`.
Omit fields that are unknown or not verified. A cover must be an absolute private JPEG path with a
recorded usage basis. Every evidence URL must use HTTPS and name the fields it supports.

```json
{
  "schemaVersion": 1,
  "metadata": {
    "album": "Verified release",
    "albumArtist": ["Verified artist"],
    "trackNumber": "1/10",
    "year": "2026",
    "genre": ["Pop"]
  },
  "sourceEvidence": [
    {
      "url": "https://artist.example/releases/example",
      "kind": "official_artist",
      "fields": ["album", "albumArtist", "trackNumber", "year", "genre"]
    }
  ],
  "cover": {
    "path": "/absolute/private/path/cover.jpg",
    "usageBasis": "Documented permission or other verified basis"
  }
}
```

## One-song lifecycle

Set only paths and non-secret endpoints in shell variables. Never put the token value in argv, an
environment variable, a URL, output, or a saved transcript.

```sh
npm run id3:organize -- candidates --api https://service.example/api/v1 --token-file /absolute/private/token --title "Exact title"
npm run id3:organize -- inspect --api https://service.example/api/v1 --token-file /absolute/private/token --track-id TRACK_ID
npm run id3:organize -- metadata-preview --api https://service.example/api/v1 --token-file /absolute/private/token --manifest /absolute/private/manifest.json --track-id TRACK_ID --revision REVISION
npm run id3:organize -- cover-upload --api https://service.example/api/v1 --token-file /absolute/private/token --manifest /absolute/private/manifest.json --library-id LIBRARY_ID
npm run id3:organize -- metadata-submit --api https://service.example/api/v1 --token-file /absolute/private/token --manifest /absolute/private/manifest.json --track-id TRACK_ID --revision REVISION --cover-upload-id UPLOAD_ID --operation-id STABLE_OPERATION_ID
npm run id3:organize -- metadata-status --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json --track-id TRACK_ID
npm run id3:organize -- metadata-status --api https://service.example/api/v1 --token-file /absolute/private/token --track-id TRACK_ID --job-id METADATA_JOB_ID
npm run id3:organize -- metadata-recheck --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json --track-id TRACK_ID
npm run id3:organize -- metadata-retry --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json --track-id TRACK_ID
npm run id3:organize -- organization-preview --api https://service.example/api/v1 --token-file /absolute/private/token --track-id TRACK_ID --revision RESULT_REVISION
npm run id3:organize -- organization-submit --api https://service.example/api/v1 --token-file /absolute/private/token --manifest /absolute/private/manifest.json --track-id TRACK_ID --revision RESULT_REVISION --metadata-job-id METADATA_JOB_ID --operation-id STABLE_OPERATION_ID --poll-attempts 180 --poll-interval-ms 1000 --recovery-retries 1
npm run id3:organize -- organization-adopt-no-op --api https://service.example/api/v1 --token-file /absolute/private/token --manifest /absolute/private/manifest.json --track-id TRACK_ID --revision RESULT_REVISION --metadata-job-id METADATA_JOB_ID --operation-id STABLE_OPERATION_ID
npm run id3:organize -- scan-start --api https://service.example/api/v1 --token-file /absolute/private/admin-token
npm run id3:organize -- scan-status --api https://service.example/api/v1 --token-file /absolute/private/admin-token
```

Title/artist claims and optional-field claims are separate server contracts. If a manifest mixes
them, split the change into sequential manifests. Keep the last successful metadata job ID and its
result revision for organization submission. Reuse the same operation ID after a lost response.
If that replay is already `succeeded`, the client checkpoints the terminal response once and does
not attempt a second identical journal transition.

For a standalone one-song amendment, retain the accepted metadata job ID in the private recovery
record and use `metadata-status --track-id ... --job-id ...` without a collection state file. The
client validates the returned job ID and exact target item. Collection status remains bound to the
existing journal checkpoint, even when a caller also supplies a job ID.

When the fresh organization preview returns exact `no_op`, use
`organization-adopt-no-op` instead of `organization-submit`. The distinct endpoint repeats the
same metadata job, result revision, evidence, current binding, and exact managed-path checks, then
records a terminal succeeded organization without a worker claim, file move, scan, or reference
mutation. Any `ready` plan, stale revision, changed request body, or nonidentical old/new binding is
rejected. Do not use this command to bypass a destination conflict or a real move.

A deployed worker may have recorded pre-rename SQLite contention as a terminal failure before the
contention recovery fix. Preserve the journal and replay `organization-submit` with the exact same
operation-bound state, metadata job, revision, and evidence. The server revalidates the current
principal and source before resealing only that existing job; it never creates a replacement intent.
The replay is refused for a changed body, a non-contention failure, an existing successor, or a
source/revision mismatch.
`metadata-submit` is a single-shot flow: after the server accepts the job, or if submission fails
after a claim was granted, the client idempotently releases that claim. The accepted job continues
under its durable grant and file fence, so the next claim need not wait for the lease to expire.

To recover `metadata-submit`, run the same command again with the same manifest, revision, cover
upload ID, and state file (or `--operation-id` without one). Each run takes a new claim, and the
claim is not part of what was submitted.

- `network`: both responses were lost. The rerun returns and checkpoints the job that was already
  accepted, even when that job still owns the file or has already changed its revision. When a
  `metadata-retry` has replaced that job since, the journal keeps the retry and the rerun returns it.
- `http_422`: every target was rejected, for example because the file was busy for a moment. The
  rerun is judged again. The limit is a rejection stored under a claim generation that the claim
  never had, which only a hand-written request produces: that operation stays at `http_409`.
- `claim`: no claim was granted, and no job was accepted for this operation and content.
- `http_409`: this operation was already submitted with different content, or this account's own
  earlier claim is still live. Repeat the original content, or wait for the claim to expire.

Never change the manifest or revision of an operation that may have been accepted. Deploy the
matching API before using a newer client: an older API records the client's lookup as a rejection.

Stop when candidate search is not exact, evidence is incomplete, metadata preview rejects a field,
or organization preview reports a collision. A `ready` preview uses `organization-submit`; an exact
`no_op` preview uses only `organization-adopt-no-op`. `status` performs a read; `retry` is valid only for a
server-reported `recovery_required` checkpoint. Polling and automatic recovery are bounded.
`response` means that a server response did not match its contract.

An organization job that has not moved its file yet waits while Gonic, the database, or the file is
unavailable, for up to one day after it was accepted. Failed recovery repeats with growing pauses of
up to 15 minutes. Its stage does not change meanwhile, so read `status` again later instead of
submitting again; `retry` starts a waiting recovery at once. After an offline restore or an
invalidated authorization policy, a job that still has to move favorites and playlists cannot
continue: it stays at `recovery_required` with `permission_changed`, and `retry` answers `http_409`.

## Collection batch lifecycle

### Explicit reconsideration after completion

After a new user request to reconsider an exact skipped collection item, use
`batch-reopen-skipped`. This is a journal-only operation: it performs a fresh authenticated
metadata read, requires the supplied revision and an editable exact track binding, then archives
the complete original journal in a new private backup before atomically reopening that one item.
It does not submit metadata or organize media. Research and ordinary preview/submit/verification
are still required after `batch-next`.

```sh
npm run id3:organize -- batch-reopen-skipped --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json --track-id TRACK_ID --revision FRESH_REVISION --operation-id STABLE_RECONSIDERATION_ID --backup-file /absolute/private/batch-before-reconsideration.json
```

Only a finished favorites/playlist journal and an unmutated `skipped` item are eligible. Completed
items, accepted jobs/uploads, stopped journals, and unorganized-sweep child journals are rejected.
Preserve held items by never selecting them. Other frozen items and the selection revision are
unchanged; the reconsidered item receives new deterministic operation IDs. Replaying the same
reconsideration ID preserves subsequent accepted checkpoints and performs no metadata write.
Use the same backup and ID to recover after a crash between backup fsync and journal replacement.
The backup must be an owner-only regular file in the journal directory; unsafe paths or a different
existing backup fail closed. Reconsider only one item at a time and finish it before reopening another.

Freeze exactly one current-account collection before researching any item:

```sh
npm run id3:organize -- batch-start --api https://service.example/api/v1 --token-file /absolute/private/token --source favorites --state-file /absolute/private/batch.json
npm run id3:organize -- batch-start --api https://service.example/api/v1 --token-file /absolute/private/token --source playlist --playlist-id OPAQUE_ID --state-file /absolute/private/batch.json
npm run id3:organize -- batch-next --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json
npm run id3:organize -- batch-status --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json
```

When more than one account can reference the same Gonic song, create one private reference snapshot
per account before organization. After the organization job returns the successor track, restore
and verify every account before advancing either batch:

```sh
npm run id3:organize -- references-snapshot --api https://service.example/api/v1 --token-file /absolute/private/account-token --track-id TRACK_ID --reference-file /absolute/private/account-track-references.json
npm run id3:organize -- references-restore --api https://service.example/api/v1 --token-file /absolute/private/account-token --track-id TRACK_ID --new-track-id NEW_TRACK_ID --reference-file /absolute/private/account-track-references.json
npm run id3:organize -- batch-adopt-successor --api https://service.example/api/v1 --token-file /absolute/private/other-account-token --state-file /absolute/private/other-account-batch.json --track-id TRACK_ID --new-track-id NEW_TRACK_ID --manifest /absolute/private/combined-verified-manifest.json --reference-file /absolute/private/other-account-track-references.json
npm run id3:organize -- batch-reconcile-shared-successor --api https://service.example/api/v1 --token-file /absolute/private/other-account-token --state-file /absolute/private/other-account-batch.json --track-id TRACK_ID --new-track-id NEW_TRACK_ID --manifest /absolute/private/combined-verified-manifest.json --reference-file /absolute/private/other-account-track-references.json
```

`references-snapshot` records only the authenticated account's favorite bit and owned playlists
containing the old track. `references-restore` requires a successful server-recorded old-to-new
organization relation, accepts only the exact baseline or post-scan state, restores duplicate
occurrences and order idempotently, and verifies authenticated readback. A concurrent playlist edit
is a conflict. `batch-adopt-successor` is only for an untouched frozen favorites item; it requires
the account's checkpointed pre-move reference snapshot after `references-restore`, then verifies the
unique successor candidate, manifest fields, front JPEG, favorite, and owned playlists before
recording success without a second file move. For recovery when the pre-move snapshot does not
exist, capture a new private `references-snapshot` of the successor and pass that file instead; the
client accepts only a starred successor snapshot whose playlists all contain that successor.
If this account already has a succeeded metadata checkpoint for the old track before another
account moves it, use `batch-reconcile-shared-successor` with the original restored reference
snapshot. It requires the accepted metadata checkpoint, no organization job, an absent old
candidate, a unique successor matching the verified manifest and front cover, and a server-verified
old-to-new reference restore. It preserves the accepted metadata job and records the shared
successor without submitting a second organization job. A fresh successor-only snapshot is not
accepted for this recovery.

If an explicitly authorized unorganized sweep deletes a byte-level duplicate after metadata was
accepted, do not edit the child journal. First prove that the source file is absent after a scan,
that exactly one existing candidate matches the combined required/optional manifests and front
JPEG, and that the source reference snapshot is unstarred with no owned-playlist occurrences. Then
reconcile the accepted checkpoint to that existing track:

```sh
npm run id3:organize -- batch-reconcile-deleted-duplicate --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/unorganized-child.json --track-id DELETED_TRACK_ID --new-track-id EXISTING_TRACK_ID --required-manifest /absolute/private/required.json --manifest /absolute/private/optional.json --reference-file /absolute/private/deleted-track-references.json
```

This command never deletes media or references and is valid only for the current schema-version-3
unorganized item at `metadata_accepted`. It preserves the accepted metadata checkpoints and records
the verified existing track as `already_organized`; any still-visible source, nonempty reference,
manifest mismatch, missing front JPEG, or unrelated journal fails closed.

If the user instead explicitly chooses to keep both files and terminally skip the duplicate, in a
favorites, playlist or unorganized journal, do not delete either file and do not hand-edit the journal. Recheck the collision and
record that narrow outcome with:

```sh
npm run id3:organize -- batch-skip-destination-conflict --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/unorganized-child.json --track-id TRACK_ID
```

This command is valid for the current item of any collection or sweep at `metadata_accepted`, with a
successful final metadata checkpoint and no organization job. It sends
a fresh organization preview using the checkpointed result revision and transitions to
`skipped(destination_conflict)` only when the server still returns that exact error. It never moves
or deletes media, changes references, or weakens ordinary `batch-skip`. The retained source can be
selected again by a later fresh unorganized sweep.

If the user explicitly chooses to replace a duplicate normalized destination, first snapshot the
source and displaced track references for every configured account and copy the exact regular-file
destination to an owner-only recoverable backup. After verifying the backup, remove only that
destination and submit the same journal-bound organization job. A previously managed different-
audio destination can leave that accepted job in gonic-owned conflict recovery even though the new
file is already at the target. In that case create a mode-`0600` replacement manifest outside the
repository containing `schemaVersion: 1`, the displaced track ID, the absolute private backup
receipt path, and every absolute private reference-snapshot path, then run:

```sh
npm run id3:organize -- organization-replacement-approve --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/unorganized-child.json --track-id TRACK_ID --replacement-manifest /absolute/private/replacement.json
```

The client sends only SHA-256 evidence digests. The API accepts the approval only for the same PAT,
accepted job, exact target-bound displaced MediaLink, and a scanning/recovery item. Rebinding still
requires one verified regular MP3 curation row per side, no active claims or active displaced work,
and no retired-key collision. It retires only the displaced binding, tombstones its current
curation projection, preserves its immutable metadata/organization history, and keeps the source
MediaLink as the successor. Restore and compare both the source and displaced reference snapshots
for every configured account before advancing. When Gonic reuses the displaced ID as the
successor, restore the verified per-account union in one request:

```sh
npm run id3:organize -- references-restore --api https://service.example/api/v1 --token-file /absolute/private/account-token --track-id SOURCE_TRACK_ID --new-track-id DISPLACED_SUCCESSOR_ID --reference-file /absolute/private/source-references.json --replacement-reference-file /absolute/private/displaced-references.json
```

The replacement snapshot must be bound to the same API and PAT, must identify the reused successor
ID, and must have the same name, owner, and complete ordered members as the source snapshot for any
playlist appearing in both. The
client unions disjoint playlists and favorite state, submits one ledger-validated restore, requires
an exact combined readback, and checkpoints both private snapshots. If both predecessor IDs
occurred in the same playlist, Gonic may temporarily collapse them to one successor; the restore
endpoint accepts only that ledger-proven collapsed state and reconstructs every captured occurrence
in order. Do not use this approval to bypass an unbacked collision, an ambiguous target, or a
missing snapshot.

`batch-next` returns the first unfinished unique track and its occurrence count. Run the existing
cover, metadata, organization submit, and status commands with both `--state-file` and that exact
`--track-id`. The journal creates all stable operation IDs before mutation, reuses them after a
lost response, and atomically checkpoints accepted upload/job IDs, result revision, new track ID,
and server stage. Each cover image gets its own upload operation derived from the journal's cover
operation and the image, so a different JPEG can replace an upload before metadata submission and
the same JPEG returns the same upload. `cover-upload` first reads back the upload that the journal
holds: while the server still has it and it is the same JPEG, the command returns that upload,
without `expiresAt`, and uploads nothing. Only when the server no longer has it is a new one made, so
running `cover-upload` again never replaces an upload that a lost `metadata-submit` already used.
Polling checkpoints every stage that it sees, including a final failure. A succeeded item is never
selected again; an accepted item is returned for exact replay or status readback.

Only a non-mutating research outcome may be skipped:

```sh
npm run id3:organize -- batch-skip --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json --track-id TRACK_ID --skip-reason ambiguous_release
```

Allowed reasons are `ambiguous_release`, `official_evidence_missing`, `unsupported_format`,
`metadata_incomplete`, and `destination_conflict`. A skip is refused after an accepted metadata or
organization job. An uploaded cover alone does not prevent it: the upload expires unused and its ID
stays in the journal.

`batch-skip`, `batch-skip-destination-conflict`, and `batch-block` share one more condition: the
server has no metadata or organization job for the track, from any account, that can still change
the file. Otherwise they fail with `unfinished_work` and change nothing. The usual cause is a job
whose response was lost, so first rerun the command that failed with `network`: `metadata-submit`,
`metadata-retry`, or `organization-submit`, each with its original input. It records the accepted
job, and the song then continues from there. If the job belongs to another account, wait for it.
Rerun a lost command even when an ending would be accepted, because a job that has already finished
does not prevent one.

The check reads the curation inventory for every account's work and this token's own job list. When
the inventory cannot identify the track's file, for example because its row is tombstoned, only this
token's jobs are visible, and a queued job of another account does not prevent the ending. Before
ending a song that disappeared from the library, make sure that no other account is editing it.

Accepted work that cannot finish ends with `batch-block`:

```sh
npm run id3:organize -- batch-block --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/batch.json --track-id TRACK_ID
```

It reads the server first and records `blocked` with one of these reasons:

- The organization job ended as `failed` or `conflict`: the server's error code.
- The metadata job ended as `failed` or `conflict`: the server's error code.
- The metadata job ended as `recovery_required`: `recovery_required`.
- A fresh organization preview of the accepted metadata returns an error: the preview's code.
- The preview is refused, and a fresh read shows another revision (`file_changed`) or no track
  (`track_missing`). When the preview answers 409 and the read answers 409 or 422, the track ID now
  names another file, or the file was replaced by one that is not readable audio or is larger than
  the server's limit: `file_changed`. A preview that answers 422 ends nothing (`http_422`): the file
  is unchanged, and the server's tag tools failed to read it.
- The file is unchanged, but the preview is refused because the metadata job stays at `reflecting`
  with `reflection_mismatch`: `reflection_mismatch`. A job that waits only for its album is not
  refused; organize it.
- The file is unchanged, but the metadata job stays at `reflecting` with `reflection_unavailable`,
  and by the server's own clock its file was saved at least one hour ago: `reflection_unavailable`.

Otherwise it fails with `not_blocked`, or with the failure of the request itself, and changes
nothing. Accepted jobs, revisions, and stages stay in the journal, and nothing on the server is
undone. `batch-next` then returns the next item.

A blocked song cannot be reopened, so use the recovery that the server offers first:
`metadata-retry` for an unsaved failure, `organization-submit` for recorded SQLite contention, and
`retry` for an organization job at `recovery_required`, which `batch-block` never ends. Before
blocking on `unsafe_source` or `unsafe_target`, run `organization-preview` again a few minutes
later: a short storage fault gives the same answer as a path that is really unsafe. For the same
reason, check that the music library is mounted and complete before blocking on a missing track. The
server answers 503, which ends nothing, when the music root is no longer the directory that it saw
at startup, when a file cannot be read in time, or when Gonic is out. It cannot tell an emptied
library folder, or an unmounted folder below the music root, from deleted songs. After the music root
is mounted again, restart the server so that it accepts the new directory. Also start the server
only after the music is mounted: started on an empty mount point, it takes that for the library and
reports every song as missing. For `reflection_mismatch`
and `reflection_unavailable`, run `metadata-recheck` and then `metadata-status` first, because a new
scan can still show the saved values. `batch-block` judges the stage that the journal recorded last,
so run `metadata-status` whenever the server's stage may have moved on.

What remains after a block:

- `recovery_required` without a saved file: the server could not tell what the file contains. It
  keeps every later edit off that file until an operator compares the file with its backup. Do not
  submit the song in another batch before that.
- `recovery_required` with a saved file: the edit is on disk, and only its verification or its
  references need attention. Check the tags, favorites, and playlists. An administrator can restore
  the previous file, or a later batch can edit and organize the song again.
- `file_changed`: something else changed the file after the last metadata step. Read its current
  values and start again in a later batch.
- `reflection_mismatch`: the edit is on disk, but Gonic shows other values. The server keeps later
  edits off the file until a scan shows the saved values. Compare the tags with Gonic, then recheck
  the job, or let an administrator restore the previous file.
- `reflection_unavailable`: the edit is on disk, but the server could not look it up in Gonic. It
  keeps trying, and keeps later edits off the file until it succeeds. Check the scan and whether
  Gonic lists the file at its path exactly once.
- `track_missing`: the track ID or its file no longer exists. Find the file under its new ID, or
  confirm that it was deleted, and check its favorites and playlists.

Item-local failures leave the next item available. Authentication, authorization, upstream, policy,
or scope failures stop the batch with all checkpoints preserved; after correcting the cause, an
explicit `batch-next` resumes the same unfinished item. Concurrency is one journal command at a
time via the private lock file.

Journals, sweep parents and reference guards share one file module. Each is at most 8 MiB when it is
created and 16 MiB when it is read or updated; a larger one fails with the capacity code of its kind
(`reference_capacity`, `sweep_capacity`). A command that finds the state file in use fails with its
lock code, for a reference guard `reference_locked`. A lock whose process no longer exists is taken
over by exactly one waiting command, so an interrupted command needs no manual cleanup. Do not
delete a `.lock` or `.lock.takeover` file while a command runs.

The journal contains only API/credential fingerprints, the frozen selection revision, redacted
source and display metadata, occurrence indexes, stable operation IDs, opaque server IDs, and
state/error codes. When Gonic gives an unfinished item the ID that a finished item used to have,
both items keep that ID and commands apply to the unfinished one. It never contains the PAT, manifest or evidence body, JPEG/lyrics bytes, or a
private media path. `batch-next` and `batch-status` likewise emit only safe display/checkpoint data.

Collection orchestration is strictly sequential. Before research, report only the source kind and
frozen occurrence, unique-item, duplicate-occurrence, empty, or oversized result; derive any count
not printed by the client from the private journal without exposing its path or source/account
metadata. An empty or rejected selection causes zero mutation.

Apply the one-song evidence, cover, metadata, organization, and final verification standard to each
unique item returned by `batch-next`. Ambiguous release, missing official evidence, unsupported
format, incomplete move metadata, and a pre-submit destination collision are item-local outcomes;
record the allowed short reason before any accepted mutation and continue. Authentication/scope or
policy changes, exhausted upstream availability, invalid/locked journal state, strict response
decode failures, and failures after mutation acceptance stop all later items.

When the verified release requires both a title/artist correction and optional fields, split the
manifest into a required-fields manifest and an optional-fields manifest. Upload the cover first,
submit the required manifest with the current revision, re-inspect after its successful result, then
submit the optional manifest with that result revision. The private schema-version-2 journal owns a
different stable operation/checkpoint for each metadata purpose; organization must use the final
successful metadata job and revision. Existing schema-version-1 journals are normalized on read and
atomically upgraded on their next checkpoint, preserving their prior metadata operation as the
optional step. Do not edit or recreate a live journal to perform this upgrade.

If an accepted metadata submit returns before its item succeeds, use `metadata-status` with the
same state file and track. It reads the journal-owned job ID and checkpoints the server's current
stage/result revision without acquiring a new claim or replaying the mutation. Continue to the next
metadata step only after that checkpoint reports a successful nonempty result revision.
`metadata-status` is also the recovery command when the saved step is already successful but Gonic
assigned a different current track ID during reflection. The client re-reads that exact saved job
and atomically rebinds only the active journal item after a successful result with a nonempty
revision; the stable metadata and organization operation IDs remain unchanged. Resume later
inspect, optional metadata, reference, and organization commands with the rebound track ID returned
by `batch-next` or `sweep-next`.

If a saved item remains `reflecting` after bounded status polling, use `metadata-recheck` once with
the same state file and track. The client binds the parent job and item to the current journal,
derives one stable recheck intent, and preserves the accepted result revision while the server runs
a fresh bounded scan. It refuses unsaved, terminal, unrelated, or revision-mismatched items.

When that exact accepted metadata item reaches `failed` or `conflict` before saving the file and the
server advertises `retry`, use `metadata-retry` once with the same state file and track. The client
reads the parent item, derives one stable child-retry intent, replays a lost response idempotently,
and replaces only that metadata step's job checkpoint. It refuses saved failures, another PAT's
job, and failures without the server-owned retry action.

Gonic can temporarily keep the directory-level album projection until the file moves. A final
metadata checkpoint with a nonempty result revision may therefore remain `reflecting`; pass it only
to organization preview. Continue solely when the server returns `ready`, since the server verifies
that album is the only allowed pending projection before accepting organization.

For a new-session resume, reuse the same API, token file, and state file, then call `batch-next`.
Resume the returned accepted job/revision checkpoint exactly; never research or mutate a succeeded
item again. Final output contains total/succeeded/skipped/blocked counts and only public song display
names plus short reasons for unsuccessful items. Do not print stable operation IDs, opaque account
identifiers, source responses, evidence bodies, or private paths.

## Explicit unorganized-library sweep

Use this mode only when the user explicitly requests all currently unorganized songs for the PAT's
principal. Do not accept an account, username, library, or filesystem-path selector. Use a new
private parent path, or the exact existing parent when resuming:

```sh
npm run id3:organize -- sweep-start --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/unorganized-sweep.json
npm run id3:organize -- sweep-status --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/unorganized-sweep.json
npm run id3:organize -- sweep-next --api https://service.example/api/v1 --token-file /absolute/private/token --state-file /absolute/private/unorganized-sweep.json
```

`sweep-start` captures every immutable snapshot page into mode-`0600` child journals of at most
1,000 items before processing can begin. An existing capturing parent resumes its bound cursor only
when the API and credential fingerprints match. Expiry, scope change, malformed/incomplete capture,
or count mismatch never becomes runnable. The server's refusal is reported by name:
`inventory_incomplete` means that the inventory is not ready yet, and `snapshot_capacity` means that
too many selections are stored; both allow the same command later.

`sweep-next` selects exactly one child/item. A live media-link state of `organized`, `processing`,
`attention`, or `unknown` records `already_organized`, `deferred_processing`,
`deferred_attention`, or `blocked_identity` without a metadata or organization request. Only
`needs_organization` enters the existing batch-bound research and mutation workflow. Resolve the
returned relative child file beneath the validated parent directory and use that child as the
existing commands' `--state-file`; never accept an arbitrary child path.

Use `sweep-status` for aggregate progress. `completed_with_summary` means every frozen item has an
outcome, not necessarily that every file is organized. Keep succeeded, already, skipped, deferred,
attention, unknown/identity-blocked, blocked, and remaining counts distinct. Do not expose the
parent/child paths, PAT, item-title list, operation/job IDs, or source responses.

## Deployment and recovery

Apply `compose.imports.yaml`, `compose.metadata.yaml`, then `compose.automation.yaml`. Organization
readiness requires the organization policy and the healthy shared metadata worker. Confirm the
`metadata.organization` capability is `available` before mutation.

After success, verify decoded audio identity, ID3v2.3 values and arrays, exactly one front JPEG,
the managed path, old-path absence, the new gonic song/album, playlist occurrence order, star state,
and same-source reimport deduplication. Record only booleans, counts, status, and redacted IDs. Never
copy private media, paths, account data, credentials, manifests, or source responses into Git.
