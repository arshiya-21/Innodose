/**
 * The columns every Inodose application table must have (taken from a working installation).
 * At start-up, after the setup scripts, any of these columns missing from an existing table is added
 * (ALTER TABLE ... ADD COLUMN). Existing columns and rows are never changed. Generated — keep in step with migrations/.
 */
export const APP_TABLE_COLUMNS: Record<string, [column: string, definition: string][]> = {
  "permissions": [
    [
      "role_id",
      "char(36) NOT NULL"
    ],
    [
      "name",
      "varchar(100) NOT NULL"
    ],
    [
      "description",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "perms_json",
      "longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`perms_json`))"
    ],
    [
      "created_at",
      "timestamp NOT NULL DEFAULT current_timestamp()"
    ]
  ],
  "users": [
    [
      "id",
      "char(36) NOT NULL"
    ],
    [
      "username",
      "varchar(100) NOT NULL"
    ],
    [
      "password_hash",
      "char(64) NOT NULL"
    ],
    [
      "full_name",
      "varchar(255) NOT NULL"
    ],
    [
      "email",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "role_id",
      "char(36) NOT NULL"
    ],
    [
      "active",
      "tinyint(1) NOT NULL DEFAULT 1"
    ],
    [
      "created_at",
      "timestamp NOT NULL DEFAULT current_timestamp()"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "sessions": [
    [
      "token",
      "char(36) NOT NULL"
    ],
    [
      "user_id",
      "char(36) NOT NULL"
    ],
    [
      "expires_at",
      "datetime NOT NULL"
    ],
    [
      "created_at",
      "timestamp NOT NULL DEFAULT current_timestamp()"
    ]
  ],
  "company_info": [
    [
      "id",
      "tinyint(4) NOT NULL DEFAULT 1"
    ],
    [
      "name",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "address",
      "text NOT NULL"
    ],
    [
      "phone",
      "varchar(50) NOT NULL DEFAULT ''"
    ],
    [
      "email",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "gstin",
      "varchar(50) NOT NULL DEFAULT ''"
    ],
    [
      "logo_data_url",
      "mediumtext NOT NULL"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "machines": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "product_id",
      "varchar(50) NOT NULL"
    ],
    [
      "name",
      "varchar(100) NOT NULL"
    ],
    [
      "production_line",
      "varchar(100) NOT NULL"
    ],
    [
      "active",
      "tinyint(1) NOT NULL DEFAULT 1"
    ],
    [
      "date_added",
      "date NOT NULL DEFAULT (curdate())"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "machine_state": [
    [
      "machine_id",
      "int(11) NOT NULL"
    ],
    [
      "mode",
      "enum('auto','manual','joystick') NOT NULL DEFAULT 'auto'"
    ],
    [
      "applied_component_id",
      "varchar(20) DEFAULT NULL"
    ],
    [
      "applied_pouring_time",
      "smallint(6) DEFAULT NULL"
    ],
    [
      "applied_flow_rate",
      "decimal(5,2) DEFAULT NULL"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "applied_at",
      "timestamp NULL DEFAULT NULL"
    ],
    [
      "current_component_id",
      "varchar(255) DEFAULT NULL"
    ],
    [
      "current_since",
      "timestamp NULL DEFAULT NULL"
    ],
    [
      "applied_source",
      "varchar(10) NULL DEFAULT NULL"
    ]
  ],
  "inoculant_types": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "name",
      "varchar(100) NOT NULL"
    ],
    [
      "sort_order",
      "int(11) NOT NULL DEFAULT 0"
    ]
  ],
  "inoculants": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "name",
      "varchar(100) NOT NULL"
    ],
    [
      "type_id",
      "int(11) NOT NULL"
    ],
    [
      "application",
      "varchar(100) NOT NULL"
    ],
    [
      "size_mm",
      "varchar(50) NOT NULL"
    ],
    [
      "specific_gravity",
      "decimal(5,2) DEFAULT NULL"
    ],
    [
      "content_pct",
      "decimal(5,2) DEFAULT NULL"
    ],
    [
      "updated_at",
      "timestamp NULL DEFAULT NULL ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "components": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "component_id",
      "varchar(20) NOT NULL"
    ],
    [
      "name",
      "varchar(255) NOT NULL"
    ],
    [
      "pouring_temp_min_c",
      "smallint(6) NOT NULL"
    ],
    [
      "pouring_temp_max_c",
      "smallint(6) NOT NULL"
    ],
    [
      "pouring_time_sec",
      "smallint(6) NOT NULL"
    ],
    [
      "flow_rate_gms_sec",
      "decimal(5,2) NOT NULL"
    ],
    [
      "expected_dosage_gms",
      "smallint(6) NOT NULL"
    ],
    [
      "grade",
      "varchar(20) NOT NULL"
    ],
    [
      "pattern",
      "varchar(50) NOT NULL DEFAULT ''"
    ],
    [
      "inoculant_id",
      "int(11) DEFAULT NULL"
    ],
    [
      "bunch_weight_kg",
      "smallint(6) NOT NULL"
    ],
    [
      "active",
      "tinyint(1) NOT NULL DEFAULT 1"
    ],
    [
      "created_at",
      "timestamp NOT NULL DEFAULT current_timestamp()"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "plc_config": [
    [
      "id",
      "tinyint(4) NOT NULL DEFAULT 1"
    ],
    [
      "ip_address",
      "varchar(100) NOT NULL DEFAULT '192.168.0.12'"
    ],
    [
      "tags",
      "longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`tags`))"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "setpoint_tags",
      "longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`setpoint_tags`))"
    ]
  ],
  "plc_change_log": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "machine_id",
      "int(11) NOT NULL"
    ],
    [
      "created_at",
      "timestamp NOT NULL DEFAULT current_timestamp()"
    ],
    [
      "username",
      "varchar(100) NOT NULL"
    ],
    [
      "full_name",
      "varchar(150) DEFAULT NULL"
    ],
    [
      "mode",
      "varchar(10) NOT NULL"
    ],
    [
      "prev_mode",
      "varchar(10) DEFAULT NULL"
    ],
    [
      "component_id",
      "varchar(20) DEFAULT NULL"
    ],
    [
      "component_name",
      "varchar(255) DEFAULT NULL"
    ],
    [
      "prev_component_name",
      "varchar(255) DEFAULT NULL"
    ],
    [
      "pouring_time",
      "decimal(6,2) DEFAULT NULL"
    ],
    [
      "prev_pouring_time",
      "decimal(6,2) DEFAULT NULL"
    ],
    [
      "flow_rate",
      "decimal(6,2) DEFAULT NULL"
    ],
    [
      "prev_flow_rate",
      "decimal(6,2) DEFAULT NULL"
    ],
    [
      "plc_status",
      "varchar(10) NOT NULL"
    ],
    [
      "plc_message",
      "varchar(500) DEFAULT NULL"
    ]
  ],
  "email_settings": [
    [
      "id",
      "tinyint(4) NOT NULL DEFAULT 1"
    ],
    [
      "enabled",
      "tinyint(1) NOT NULL DEFAULT 0"
    ],
    [
      "smtp_host",
      "varchar(255) NOT NULL DEFAULT 'smtp.gmail.com'"
    ],
    [
      "smtp_port",
      "varchar(10) NOT NULL DEFAULT '587'"
    ],
    [
      "security",
      "varchar(10) NOT NULL DEFAULT 'starttls'"
    ],
    [
      "username",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "password",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "from_name",
      "varchar(100) NOT NULL DEFAULT 'Inodose Alerts'"
    ],
    [
      "from_email",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ],
    [
      "verified",
      "tinyint(1) NOT NULL DEFAULT 0"
    ],
    [
      "verified_at",
      "timestamp NULL DEFAULT NULL"
    ]
  ],
  "alert_config": [
    [
      "alert_type",
      "varchar(100) NOT NULL"
    ],
    [
      "enabled",
      "tinyint(1) NOT NULL DEFAULT 1"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "alert_tolerances": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "alert_type",
      "varchar(100) NOT NULL"
    ],
    [
      "min_tolerance",
      "float DEFAULT NULL"
    ],
    [
      "max_tolerance",
      "float DEFAULT NULL"
    ],
    [
      "updated_at",
      "timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "alert_users": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "alert_name",
      "text DEFAULT NULL"
    ],
    [
      "email",
      "text DEFAULT NULL"
    ],
    [
      "enabled",
      "int(11) DEFAULT NULL"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "alert_source": [
    [
      "id",
      "tinyint(4) NOT NULL"
    ],
    [
      "table_name",
      "varchar(128) NOT NULL DEFAULT 'innodose_casting_details_v2'"
    ],
    [
      "dose_column",
      "varchar(128) NOT NULL DEFAULT 'WEIGHT OF INOCULANT'"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ]
  ],
  "shifts": [
    [
      "id",
      "int(11) NOT NULL AUTO_INCREMENT"
    ],
    [
      "name",
      "varchar(50) NOT NULL"
    ],
    [
      "start_time",
      "time NOT NULL"
    ],
    [
      "end_time",
      "time NOT NULL"
    ]
  ],
  "db_details": [
    [
      "id",
      "tinyint(4) NOT NULL DEFAULT 1"
    ],
    [
      "db_type",
      "varchar(20) NOT NULL DEFAULT 'mysql'"
    ],
    [
      "host",
      "varchar(255) NOT NULL DEFAULT 'localhost'"
    ],
    [
      "port",
      "varchar(10) NOT NULL DEFAULT '3306'"
    ],
    [
      "username",
      "varchar(100) NOT NULL DEFAULT 'root'"
    ],
    [
      "password",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "db_name",
      "varchar(100) NOT NULL DEFAULT 'inodose_test'"
    ],
    [
      "use_ssh_tunnel",
      "tinyint(1) NOT NULL DEFAULT 0"
    ],
    [
      "ssh_host",
      "varchar(255) NOT NULL DEFAULT ''"
    ],
    [
      "ssh_port",
      "varchar(10) NOT NULL DEFAULT '22'"
    ],
    [
      "ssh_user",
      "varchar(100) NOT NULL DEFAULT ''"
    ],
    [
      "ssh_private_key_path",
      "varchar(500) NOT NULL DEFAULT ''"
    ],
    [
      "updated_at",
      "timestamp NOT NULL DEFAULT current_timestamp() ON UPDATE current_timestamp()"
    ],
    [
      "updated_by",
      "varchar(100) DEFAULT NULL"
    ]
  ],
  "schema_migrations": [
    [
      "name",
      "varchar(255) NOT NULL"
    ],
    [
      "applied_at",
      "timestamp NOT NULL DEFAULT current_timestamp()"
    ]
  ]
};
