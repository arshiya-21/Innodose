-- Components master. Numeric auto-increment id as requested.
-- IF NOT EXISTS: never drop an existing components table (the gateway database may already hold data).
CREATE TABLE IF NOT EXISTS components (
  id                  INT           NOT NULL AUTO_INCREMENT,
  component_id        VARCHAR(20)   NOT NULL,
  name                VARCHAR(255)  NOT NULL,
  pouring_temp_min_c  SMALLINT      NOT NULL,
  pouring_temp_max_c  SMALLINT      NOT NULL,
  pouring_time_sec    SMALLINT      NOT NULL,
  flow_rate_gms_sec   DECIMAL(5,2)  NOT NULL,
  expected_dosage_gms SMALLINT      NOT NULL,
  grade               VARCHAR(20)   NOT NULL,
  bunch_weight_kg     SMALLINT      NOT NULL,
  active              BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_components_cid (component_id)
) ENGINE=InnoDB AUTO_INCREMENT=1;

-- No sample components: a new installation starts empty and the plant adds its own (Configurations → Components).
