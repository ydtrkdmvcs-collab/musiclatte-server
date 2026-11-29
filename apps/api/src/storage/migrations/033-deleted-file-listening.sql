CREATE TABLE deleted_file_listening_purge (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  song_id TEXT NOT NULL CHECK (length(song_id) > 0),
  through_sequence INTEGER NOT NULL CHECK (through_sequence >= 0)
) STRICT;

CREATE INDEX listening_purge_song ON listening_events(song_id, sequence);

DROP TRIGGER listening_events_no_delete;
CREATE TRIGGER listening_events_no_delete BEFORE DELETE ON listening_events
WHEN NOT EXISTS (
  SELECT 1 FROM deleted_file_listening_purge
  WHERE song_id = OLD.song_id AND through_sequence >= OLD.sequence
)
BEGIN
  SELECT RAISE(ABORT, 'Immutable listening event');
END;

-- The purge scope and its effects live in one SQLite statement, including rollback.
CREATE TRIGGER purge_deleted_file_listening AFTER INSERT ON deleted_file_listening_purge
BEGIN
  DELETE FROM listening_deliveries WHERE event_sequence IN (
    SELECT sequence FROM listening_events
    WHERE song_id = NEW.song_id AND sequence <= NEW.through_sequence
  );
  DELETE FROM listening_events
  WHERE song_id = NEW.song_id AND sequence <= NEW.through_sequence;
  DELETE FROM deleted_file_listening_purge WHERE singleton = NEW.singleton;
END;

PRAGMA user_version = 33;
