-- Rollback of 052_client_base_all. Run before the 051 rollback, and after
-- dropping client_pricing's readers (the code that syncs it reads this view).

DROP VIEW IF EXISTS client_base_all_preview;
DROP VIEW IF EXISTS client_base_all;
