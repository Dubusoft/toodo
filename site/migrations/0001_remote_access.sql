CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE handles (
  handle TEXT PRIMARY KEY,
  hostname TEXT NOT NULL UNIQUE,
  user_id INTEGER UNIQUE REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'released')),
  quarantine_until INTEGER,
  reason TEXT,
  transport TEXT,
  tunnel_id TEXT,
  dns_id TEXT,
  port INTEGER,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  operation_id TEXT,
  operation_until INTEGER,
  CHECK ((status = 'released') = (user_id IS NULL))
);

CREATE TABLE machines (
  handle TEXT PRIMARY KEY REFERENCES handles(handle),
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  request_id TEXT NOT NULL
);

CREATE TABLE connect_requests (
  id TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  machine TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  handle TEXT REFERENCES handles(handle)
);

CREATE TABLE rate_limits (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL REFERENCES handles(handle),
  action TEXT NOT NULL CHECK (action IN ('enable', 'disable', 'release', 'suspend', 'unsuspend')),
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE INDEX connect_expiry ON connect_requests(expires_at);
CREATE INDEX rate_limit_expiry ON rate_limits(window_start);
CREATE INDEX audit_handle ON audit_log(handle, created_at);
