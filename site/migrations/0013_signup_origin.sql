-- When an account was created and where its sign-up request came from, as Cloudflare reported it: the country, the
-- autonomous system number, and the autonomous system's organization name. They tell bot and review sign-ups apart
-- from real accounts. The raw IP address and the user agent are deliberately not stored. Every column is nullable:
-- accounts that exist already stay NULL, and a request Cloudflare gave no origin for leaves its fields NULL.
ALTER TABLE users ADD COLUMN created_at INTEGER;
ALTER TABLE users ADD COLUMN signup_country TEXT;
ALTER TABLE users ADD COLUMN signup_asn INTEGER;
ALTER TABLE users ADD COLUMN signup_as_org TEXT;
