-- GitHub App installations an account verified as its own, and the webhooks toodo.dev queues for the account's server
-- until it pulls and acknowledges them. A queued event is a summary of the webhook, never repository content: no
-- titles, bodies, comments, commit messages, or labels. Rows older than GitHub's 3-day redelivery window expire.
CREATE TABLE github_installations (
  installation_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_login TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX github_installation_user ON github_installations(user_id);
CREATE TABLE github_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  installation_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  action TEXT, repo TEXT, number INTEGER, head_sha TEXT, ref TEXT, state TEXT,
  merged INTEGER CHECK (merged IN (0, 1)), actor TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX github_event_user ON github_events(user_id, id);
CREATE INDEX github_event_received ON github_events(received_at);
