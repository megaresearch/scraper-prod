-- Rollback of 044_monitor_findings.sql.
--
-- Drops the monitoring tables. Their findings, dismissals included, are lost:
-- export them first if they are still needed.
--
-- The alerts the monitoring opened (fingerprint 'monitor:…') stay in `alerts`,
-- as history; the live ones are closed here, because nothing would resolve
-- them once the code is reverted.

UPDATE alerts
SET status = 'resolved', resolved_at = now()
WHERE fingerprint LIKE 'monitor:%'
  AND status IN ('open', 'acknowledged');

DROP TABLE IF EXISTS monitor_findings;
DROP TABLE IF EXISTS monitor_passes;
