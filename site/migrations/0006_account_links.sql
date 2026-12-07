-- A link code: the install command the account page shows carries one, and a machine that starts its sign-in with it
-- is approved for that account at once, with no code to approve by hand. A code works once, for an hour.
CREATE TABLE link_codes (
  code_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

-- A host grant: the proof a browser signed in to an account carries to one of the account's machines, which trades it
-- for a device token of its own there. A grant names the machine by its relay host id and works once, for two minutes.
CREATE TABLE host_grants (
  grant_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX link_code_expiry ON link_codes(expires_at);
CREATE INDEX host_grant_expiry ON host_grants(expires_at);
