-- Migration 049: Remove primary-device restriction from user_devices
-- Restores multi-device E2EE so all active registered devices receive
-- their respective encrypted envelopes.

DROP INDEX IF EXISTS idx_user_devices_one_primary;

ALTER TABLE user_devices
  DROP COLUMN IF EXISTS is_primary;
