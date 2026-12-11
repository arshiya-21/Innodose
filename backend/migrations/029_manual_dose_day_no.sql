-- Manual / Joystick doses: the PLC's current day dose number (N7:20) read when the dose stopped; the box label
-- on the Live Dashboard is "B-<day_dose_no>", like the Auto Mode rows' CURRENT DAY DOSES.
SET @has_col = (SELECT COUNT(*) FROM information_schema.columns
                WHERE table_schema = DATABASE() AND table_name = 'manual_dose_log' AND column_name = 'day_dose_no');
SET @ddl = IF(@has_col = 0,
              'ALTER TABLE manual_dose_log ADD COLUMN day_dose_no INT NULL DEFAULT NULL',
              'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
