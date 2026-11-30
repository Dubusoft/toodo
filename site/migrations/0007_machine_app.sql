-- The app a sign-in opens a machine at: the web app built for the relay at the origin of the machine's channel, which
-- the machine names when it turns remote access on. NULL, for a machine from before it did, stands for app.toodo.dev.
ALTER TABLE machine_links ADD COLUMN app TEXT;
