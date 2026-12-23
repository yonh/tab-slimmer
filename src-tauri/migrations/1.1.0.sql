-- Preserve existing archive policy; automatic sleep is opt-in for every installation.
ALTER TABLE autoclose_settings ADD COLUMN sleep_enabled INTEGER NOT NULL DEFAULT 0 CHECK (sleep_enabled IN (0, 1));
ALTER TABLE autoclose_settings ADD COLUMN sleep_after_seconds INTEGER NOT NULL DEFAULT 60 CHECK (sleep_after_seconds BETWEEN 60 AND 3600);
