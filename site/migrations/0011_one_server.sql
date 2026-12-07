-- An account has one server: the primary machine of its handle. Every other machine it links is a Dori runner that
-- works for that server and is never opened by a sign-in. A runner never becomes the primary, so signing the server out
-- leaves the account without one until a new server is connected.
-- Columns are only added. A machine that is not the primary today is the runner it will stay.
ALTER TABLE machine_links ADD COLUMN runner INTEGER NOT NULL DEFAULT 0 CHECK (runner IN (0, 1));
UPDATE machine_links SET runner = 1 WHERE is_primary = 0;

-- What a machine said it is when it asked to link: `server` or `runner`. NULL for machines from before the role was
-- sent, which link as the server while the handle has none and as a runner after that.
ALTER TABLE connect_requests ADD COLUMN role TEXT CHECK (role IN ('server', 'runner'));
