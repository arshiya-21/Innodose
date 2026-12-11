-- Machines registry.
CREATE TABLE IF NOT EXISTS machines (
  id              INT           NOT NULL AUTO_INCREMENT,
  product_id      VARCHAR(50)   NOT NULL,
  name            VARCHAR(100)  NOT NULL,
  production_line VARCHAR(100)  NOT NULL,
  active          BOOLEAN       NOT NULL DEFAULT TRUE,
  date_added      DATE          NOT NULL DEFAULT (CURRENT_DATE),
  PRIMARY KEY (id),
  UNIQUE KEY uq_machines_product (product_id),
  UNIQUE KEY uq_machines_name (name)
) ENGINE=InnoDB AUTO_INCREMENT=1;

-- No sample machines: a new installation starts empty and the plant adds its own (Configurations → Machines).
