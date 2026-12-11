-- Speed: innodose_casting_details_v2 is often created by the PLC logger (not by 004), and then has no indexes.
-- Every Dashboard / Past Records / alert query filters on datetime and compares rows with the same datetime
-- (duplicate logger rows), which without an index scans the whole table once per row.
-- Add the two indexes only when no index already starts with that column.

SET @need = (SELECT COUNT(*) = 0 FROM information_schema.statistics
              WHERE table_schema = DATABASE() AND table_name = 'innodose_casting_details_v2'
                AND column_name = 'datetime' AND seq_in_index = 1);
SET @ddl = IF(@need, 'ALTER TABLE innodose_casting_details_v2 ADD INDEX idx_casting_datetime (datetime)', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @need = (SELECT COUNT(*) = 0 FROM information_schema.statistics
              WHERE table_schema = DATABASE() AND table_name = 'innodose_casting_details_v2'
                AND column_name = 'COMPONENT ID' AND seq_in_index = 1);
SET @ddl = IF(@need, 'ALTER TABLE innodose_casting_details_v2 ADD INDEX idx_casting_component (`COMPONENT ID`)', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
