-- Remote access runs through the relay alone: the hostname opens the web app built for the relay at the primary
-- machine's host id, so a handle keeps no Cloudflare tunnel, DNS record, transport, or port. Each handle's tunnel and
-- CNAME record are deleted in Cloudflare by hand, once, when this ships (docs/remote-access-service.md).
ALTER TABLE handles DROP COLUMN transport;
ALTER TABLE handles DROP COLUMN tunnel_id;
ALTER TABLE handles DROP COLUMN dns_id;
ALTER TABLE handles DROP COLUMN port;
