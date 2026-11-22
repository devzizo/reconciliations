-- AI prompts and settings edited by the owner from /admin (take effect immediately, no redeploy).
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Every change is kept; value NULL means "reset to the default".
CREATE TABLE IF NOT EXISTS settings_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  value TEXT,
  saved_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settings_history_key ON settings_history (key, id);
