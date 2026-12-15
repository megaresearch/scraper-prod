-- Rollback of 042_one_active_web_mapping.sql. No data changes to undo.
-- Idempotent: safe to re-run.

DROP INDEX IF EXISTS uq_supermarket_products_one_active_web;
