CREATE TABLE library_file_deletions (
  id TEXT PRIMARY KEY NOT NULL,
  revision TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  session_id TEXT NOT NULL,
  link_id TEXT,
  capture_at INTEGER,
  file_identity TEXT,
  check_stars INTEGER NOT NULL DEFAULT 0,
  through_sequence INTEGER NOT NULL DEFAULT 0,
  scan_requested INTEGER NOT NULL DEFAULT 0,
  library_id TEXT NOT NULL,
  file_key TEXT NOT NULL,
  track_id TEXT NOT NULL,
  identity_json TEXT NOT NULL CHECK(json_valid(identity_json)),
  state TEXT NOT NULL CHECK(state IN ('queued','capturing','moving','captured','scanning','complete','conflict')),
  created_at INTEGER NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE UNIQUE INDEX deletion_active_file ON library_file_deletions(library_id,file_key)
WHERE state IN ('queued','capturing','moving','captured','scanning');
CREATE INDEX deletion_work ON library_file_deletions(state,retry_at);
CREATE TABLE playlist_deletion_receipts (
  deletion_id TEXT NOT NULL REFERENCES library_file_deletions(id),
  actor TEXT NOT NULL,
  PRIMARY KEY(deletion_id,actor)
) STRICT;
-- Reserve the binding through the descriptor rename and the atomic retirement of the old link.
CREATE TRIGGER deletion_reserves_binding_insert BEFORE INSERT ON media_links
WHEN EXISTS(SELECT 1 FROM library_file_deletions WHERE state='moving' AND library_id=NEW.library_id AND file_key=NEW.relative_file_key)
BEGIN SELECT RAISE(ABORT,'File deletion pending'); END;
CREATE TRIGGER deletion_reserves_binding_update BEFORE UPDATE ON media_links
WHEN EXISTS(SELECT 1 FROM library_file_deletions WHERE state='moving' AND library_id=NEW.library_id AND file_key=NEW.relative_file_key)
BEGIN SELECT RAISE(ABORT,'File deletion pending'); END;
CREATE TRIGGER deletion_reserves_download_event BEFORE INSERT ON download_events
WHEN EXISTS(SELECT 1 FROM library_file_deletions WHERE state='moving' AND link_id=NEW.media_link_id)
BEGIN SELECT RAISE(ABORT,'File deletion pending'); END;
CREATE TRIGGER deletion_reserves_publish_intent BEFORE INSERT ON import_publish_intents
WHEN EXISTS(SELECT 1 FROM library_file_deletions d JOIN import_items i ON i.id=NEW.item_id JOIN import_jobs j ON j.id=i.job_id WHERE d.state='moving' AND d.library_id=j.library_id AND d.file_key=NEW.relative_file_key)
BEGIN SELECT RAISE(ABORT,'File deletion pending'); END;
PRAGMA user_version = 34;
