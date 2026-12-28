-- Relay uplinks still to end: the token digest and relay host id of each machine that was unlinked, or whose account
-- was deleted, after it had uplinked. A row is written in the batch that deletes the machine and goes once
-- relay.toodo.dev has ended the machine's uplink, so an unlink the relay did not hear of is tried again.
CREATE TABLE relay_unlinks (
  token_hash TEXT PRIMARY KEY,
  host_id TEXT NOT NULL
);
