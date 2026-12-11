-- Fix "Data too long for column" when saving Alert Settings.
-- Installs whose alert tables existed before 006 kept their original (narrower) columns, because 006 uses
-- CREATE TABLE IF NOT EXISTS. Saving sends every alert type, so the long
-- "Warning Volume of Inoculant in Intermediate Chamber" (51 chars) failed even when unchecked.
-- Widen the alert name / email columns only when they are narrower than needed. Idempotent.

SET @need = (SELECT COUNT(*) FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'alert_config' AND column_name = 'alert_type'
                AND character_maximum_length < 100);
SET @ddl = IF(@need, 'ALTER TABLE alert_config MODIFY alert_type VARCHAR(100) NOT NULL', 'DO 0');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @need = (SELECT COUNT(*) FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'alert_tolerances' AND column_name = 'alert_type'
                AND character_maximum_length < 100);
SET @ddl = IF(@need, 'ALTER TABLE alert_tolerances MODIFY alert_type VARCHAR(100) NOT NULL', 'DO 0');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @need = (SELECT COUNT(*) FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'alert_users' AND column_name = 'alert_name'
                AND character_maximum_length < 100);
SET @ddl = IF(@need, 'ALTER TABLE alert_users MODIFY alert_name VARCHAR(100) NOT NULL', 'DO 0');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @need = (SELECT COUNT(*) FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'alert_users' AND column_name = 'email'
                AND character_maximum_length < 255);
SET @ddl = IF(@need, 'ALTER TABLE alert_users MODIFY email VARCHAR(255) NOT NULL', 'DO 0');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @need = (SELECT COUNT(*) FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'alert_users' AND column_name = 'updated_by'
                AND character_maximum_length < 100);
SET @ddl = IF(@need, 'ALTER TABLE alert_users MODIFY updated_by VARCHAR(100) NULL', 'DO 0');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
