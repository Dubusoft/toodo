-- The refresh token Sign in with Apple returns with a sign-in, kept so that deleting the account can revoke it at Apple
-- (POST https://appleid.apple.com/auth/revoke). NULL for Google, which grants no offline access, and for an Apple
-- identity that has not signed in since this migration; the next sign-in stores one.
ALTER TABLE identities ADD COLUMN refresh_token TEXT;
