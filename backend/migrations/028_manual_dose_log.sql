-- Manual / Joystick Mode doses, logged by the app from the PLC (the PLC logger only writes Auto Mode doses to
-- innodose_casting_details_v2). A dose starts when the trigger bit (default B3:75/15) turns TRUE and ends when it
-- turns FALSE: start / stop time, pouring time (stop - start) and the total weight are stored, plus the
-- per-second samples read while the bit was TRUE.
CREATE TABLE IF NOT EXISTS manual_dose_log (
  id               BIGINT AUTO_INCREMENT PRIMARY KEY,
  machine_id       INT           NULL,
  mode             VARCHAR(20)   NULL,
  component_id     VARCHAR(255)  NULL,
  start_time       DATETIME      NOT NULL,
  stop_time        DATETIME      NULL,
  pouring_time_sec DECIMAL(8,2)  NULL,
  total_weight_gms DECIMAL(10,2) NULL,
  samples          LONGTEXT      NULL,
  created_at       TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_manual_dose_start (start_time),
  KEY idx_manual_dose_component (component_id)
);
