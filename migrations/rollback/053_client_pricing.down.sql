-- Rollback of 053_client_pricing. Deploy the code that does not read or sync
-- client_pricing first. This drops what the client was served and its logical
-- deletes: dump both tables before running it.

DROP TABLE IF EXISTS client_pricing_syncs;
DROP TABLE IF EXISTS client_pricing;
