-- Rollback of 046_monitor_settings.sql.
--
-- Drops the settings table. The values saved from the panel are lost: note
-- them first if they differ from the code defaults (src/monitor/thresholds.ts).
--
-- Code that already reads the table keeps working without it: every family
-- falls back to the code defaults, with a warning in the log and Sentry.

DROP TABLE IF EXISTS monitor_settings;
