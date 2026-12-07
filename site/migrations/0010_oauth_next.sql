-- next carries the desktop app's open link (/api/v1/account/open?...&native=1) through a sign-in, so the browser goes
-- back there once signed in and the app opens through its toodo:// deep link.
ALTER TABLE oauth_states ADD COLUMN next TEXT;
