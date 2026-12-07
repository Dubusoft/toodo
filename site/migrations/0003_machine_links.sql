-- A handle links any number of machines: the Toodo server and the runner machines that work for it. Each machine has
-- its own token and, once it uplinks, its relay host id. One machine per handle is the primary: only its connector
-- serves `<handle>.<suffix>`; every machine reaches clients through the relay under its own host id.
-- The rows of machines move here with their token hashes, so the machines linked today stay signed in and stay the
-- primary of their handle. Only tables and indexes are added: machines is left as it was and is no longer read.
CREATE TABLE machine_links (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL REFERENCES handles(handle),
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  request_id TEXT NOT NULL UNIQUE,
  host_id TEXT UNIQUE,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1))
);

INSERT INTO machine_links (handle, name, token_hash, request_id, is_primary)
  SELECT handle, name, token_hash, request_id, 1 FROM machines;

CREATE INDEX machine_link_handle ON machine_links(handle);
CREATE UNIQUE INDEX machine_link_primary ON machine_links(handle) WHERE is_primary = 1;
