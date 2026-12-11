-- Where the applied pouring time / flow rate came from:
--   'panel' (or NULL) = applied in the Control Panel: temporary, back to the component master after 3 hours / new day
--   'plc'             = changed on the HMI / PLC and read back by the app: kept as long as the PLC runs them
--                       (the 3-hour reset never overwrites values the operator set on the machine)
SET @has_col = (SELECT COUNT(*) FROM information_schema.columns
                WHERE table_schema = DATABASE() AND table_name = 'machine_state' AND column_name = 'applied_source');
SET @ddl = IF(@has_col = 0,
              'ALTER TABLE machine_state ADD COLUMN applied_source VARCHAR(10) NULL DEFAULT NULL',
              'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
