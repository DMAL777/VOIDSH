-- 8e9f0cf：冻结历史格式，勿从待测代码重新生成。
PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS message_order ON messages(session_id, seq);
  CREATE INDEX IF NOT EXISTS assistant_run ON messages(session_id, json_extract(payload, '$.runId'), seq)
    WHERE json_extract(payload, '$.role') = 'assistant';
  CREATE TABLE IF NOT EXISTS approvals (
    seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    request_id TEXT UNIQUE NOT NULL, request TEXT NOT NULL, decision TEXT, resolvedAt TEXT
  );
  CREATE INDEX IF NOT EXISTS approval_order ON approvals(session_id, seq);
  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    status TEXT NOT NULL, reason TEXT, reply TEXT
  );
  CREATE INDEX IF NOT EXISTS run_session ON runs(session_id);
  CREATE TRIGGER IF NOT EXISTS message_touch AFTER INSERT ON messages BEGIN
    UPDATE sessions SET updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.session_id;
  END;
  CREATE TRIGGER IF NOT EXISTS approval_touch AFTER INSERT ON approvals BEGIN
    UPDATE sessions SET updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = NEW.session_id;
  END;
  CREATE TRIGGER IF NOT EXISTS decision_touch AFTER UPDATE OF decision ON approvals BEGIN
    UPDATE sessions SET updatedAt = NEW.resolvedAt WHERE id = NEW.session_id;
  END;
