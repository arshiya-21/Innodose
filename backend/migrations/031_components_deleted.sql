-- Component IDs the plant deleted in Configurations -> Components.
-- The automatic "add components from the dose data" job skips these, so a deleted component
-- does not come back just because it still appears in old dose rows.
-- Adding the component again by hand removes it from this list.
CREATE TABLE IF NOT EXISTS components_deleted (
  component_id VARCHAR(20)  NOT NULL,
  deleted_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_by   VARCHAR(100) NULL DEFAULT NULL,
  PRIMARY KEY (component_id)
) ENGINE=InnoDB;
