-- A new handle is the email's local part alone; the random suffix is added only while that name is taken. This drops the
-- suffix from active handles assigned before: `<base>-xxxx` becomes `<base>` when `<base>` is the owner's email local part
-- (without a `+tag`, dots and underscores as hyphens), at least 3 characters, not reserved (`site/src/handles.ts`), and not
-- held by any handle, released ones included. Of two handles with the same base, only one is renamed. Every row
-- that names the handle follows it; machines are reached by token and host id, never by handle, so linked hosts keep working
-- and learn the new name from their next reply. Foreign keys are checked when the migration commits.
PRAGMA defer_foreign_keys = on;

CREATE TABLE handle_renames AS
  SELECT handle AS old, substr(handle, 1, length(handle) - 5) AS new
  FROM handles
  WHERE status = 'active'
    AND handle GLOB '*-[a-z0-9][a-z0-9][a-z0-9][a-z0-9]'
    AND EXISTS (
      SELECT 1 FROM (
        SELECT lower(replace(replace(CASE WHEN instr(local, '+') > 0 THEN substr(local, 1, instr(local, '+') - 1) ELSE local END,
          '.', '-'), '_', '-')) AS base
        FROM (SELECT substr(email, 1, instr(email, '@') - 1) AS local FROM identities
          WHERE identities.user_id = handles.user_id AND email IS NOT NULL)
      ) WHERE base = substr(handle, 1, length(handle) - 5)
    );

DELETE FROM handle_renames
WHERE length(new) < 3
  OR new IN (SELECT handle FROM handles)
  OR new IN ('www', 'api', 'admin', 'app', 'mail', 'r', 'status', 'docs', 'blog', 'toodo', 'dubusoft', 'support', 'help',
    'login', 'account', 'connect', 'assets', 'auth', 'billing', 'cdn', 'dashboard', 'dev', 'email', 'ftp', 'git',
    'localhost', 'mcp', 'media', 'mx', 'ns1', 'ns2', 'oauth', 'postmaster', 'remote', 'root', 'security', 'smtp', 'static',
    'staging', 'test', 'web', 'webmail', 'wpad', 'about', 'accounts', 'beta', 'legal', 'news', 'privacy', 'shop', 'store',
    'terms')
  OR rowid NOT IN (SELECT min(rowid) FROM handle_renames GROUP BY new);

UPDATE handles SET
  hostname = (SELECT new FROM handle_renames WHERE old = handles.handle) || substr(hostname, length(handle) + 1),
  handle = (SELECT new FROM handle_renames WHERE old = handles.handle)
WHERE handle IN (SELECT old FROM handle_renames);
UPDATE machine_links SET handle = (SELECT new FROM handle_renames WHERE old = machine_links.handle)
WHERE handle IN (SELECT old FROM handle_renames);
UPDATE machines SET handle = (SELECT new FROM handle_renames WHERE old = machines.handle)
WHERE handle IN (SELECT old FROM handle_renames);
UPDATE connect_requests SET handle = (SELECT new FROM handle_renames WHERE old = connect_requests.handle)
WHERE handle IN (SELECT old FROM handle_renames);
UPDATE audit_log SET handle = (SELECT new FROM handle_renames WHERE old = audit_log.handle)
WHERE handle IN (SELECT old FROM handle_renames);

DROP TABLE handle_renames;
