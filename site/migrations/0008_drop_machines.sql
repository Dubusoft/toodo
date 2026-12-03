-- machines held one machine per handle. Migration 0003 copied its rows into machine_links, and nothing has read or written
-- it since. Export it before applying this migration (see docs/remote-access-service.md): the rows are not recoverable after.
DROP TABLE machines;
