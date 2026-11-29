-- Accounts sign in with Google or Apple only: email and password columns go, and each account holds the provider
-- identities that sign it in. D1 enforces foreign keys, so they are checked at the end of the migration while users
-- is rebuilt. SQLite counts the rows a deferred check leaves without a parent and forgets one only when its parent
-- is inserted, so the ids go back into the new table after the old one is dropped. Sessions cascade from users, so
-- the rebuild signs every browser out; accounts and their handles stay.
PRAGMA defer_foreign_keys = true;

CREATE TABLE user_ids AS SELECT id FROM users;
DROP TABLE users;
CREATE TABLE users (
  id INTEGER PRIMARY KEY
);
INSERT INTO users (id) SELECT id FROM user_ids;
DROP TABLE user_ids;

-- A provider account (its stable subject) signs in exactly one Toodo account, and an account has at most one identity
-- per provider. The email is kept only when the provider marks it verified, and is never used to find an account.
CREATE TABLE identities (
  provider TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  name TEXT,
  PRIMARY KEY (provider, subject),
  UNIQUE (user_id, provider)
);

-- One pending sign-in per browser round trip to a provider. user_id is set when a signed-in account connects another
-- provider; code carries a device approval through the sign-in.
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  code TEXT,
  expires_at INTEGER NOT NULL
);

CREATE INDEX oauth_state_expiry ON oauth_states(expires_at);
