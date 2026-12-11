-- The component chosen in the Control Panel stays the machine's CURRENT component (also after the temporary
-- pouring time / flow rate end). Dose rows logged from current_since on are labelled with it in
-- innodose_casting_details_v2 (the PLC has no component tag, so the logger keeps writing the old one).
SET @has_col = (SELECT COUNT(*) FROM information_schema.columns
                WHERE table_schema = DATABASE() AND table_name = 'machine_state' AND column_name = 'current_component_id');
SET @ddl = IF(@has_col = 0,
              'ALTER TABLE machine_state ADD COLUMN current_component_id VARCHAR(255) NULL DEFAULT NULL',
              'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Log of every dose row the app relabelled in innodose_casting_details_v2: old -> new component (and pattern).
CREATE TABLE IF NOT EXISTS dose_relabel_log (
  id               BIGINT AUTO_INCREMENT PRIMARY KEY,
  casting_id       BIGINT       NOT NULL,
  machine_id       INT          NULL,
  dose_datetime    DATETIME     NULL,
  old_component_id VARCHAR(255) NULL,
  new_component_id VARCHAR(255) NULL,
  old_pattern      VARCHAR(255) NULL,
  new_pattern      VARCHAR(255) NULL,
  changed_at       TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_dose_relabel_casting (casting_id),
  KEY idx_dose_relabel_time (changed_at)
);

SET @has_col = (SELECT COUNT(*) FROM information_schema.columns
                WHERE table_schema = DATABASE() AND table_name = 'machine_state' AND column_name = 'current_since');
SET @ddl = IF(@has_col = 0,
              'ALTER TABLE machine_state ADD COLUMN current_since TIMESTAMP NULL DEFAULT NULL',
              'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
