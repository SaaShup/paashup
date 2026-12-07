// Dual-dialect DDL for the Docker plugin's 15 tables, ported from the Django
// migrations of netbox_docker_plugin. Applied (and tracked in `schema_migrations`
// as `plugin:docker:0001_initial`) by paashup's `loadPlugins`.
//
// FK on-delete mirrors the source models: hosts cascade to their registries/images/
// volumes/networks/containers; containers cascade to their child rows; container→image,
// mount→volume and network_setting→network are RESTRICT.
import type { PluginMigration } from '../../plugins/types.js';

const sqlite = `
CREATE TABLE IF NOT EXISTS plugin_docker_host (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'created',
  netbox_base_url TEXT,
  agent_version TEXT,
  docker_api_version TEXT,
  operation TEXT NOT NULL DEFAULT 'none',
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS plugin_docker_registry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  serveraddress TEXT NOT NULL,
  username TEXT,
  password TEXT,
  email TEXT,
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (host_id, name)
);

CREATE TABLE IF NOT EXISTS plugin_docker_volume (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  max_size INTEGER,
  driver TEXT NOT NULL DEFAULT 'local',
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (host_id, name)
);

CREATE TABLE IF NOT EXISTS plugin_docker_network (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  driver TEXT,
  network_id TEXT,
  state TEXT NOT NULL DEFAULT 'creating',
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (host_id, name),
  UNIQUE (host_id, network_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_image (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  registry_id INTEGER NOT NULL REFERENCES plugin_docker_registry(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT 'latest',
  size INTEGER NOT NULL DEFAULT 0,
  image_id TEXT,
  digest TEXT,
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (host_id, registry_id, name, version),
  UNIQUE (host_id, image_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_container (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  image_id INTEGER NOT NULL REFERENCES plugin_docker_image(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'none',
  status TEXT,
  container_id TEXT,
  operation TEXT NOT NULL DEFAULT 'create',
  hostname TEXT,
  restart_policy TEXT NOT NULL DEFAULT 'no',
  cap_add TEXT,
  cap_drop TEXT,
  log_driver TEXT,
  sec_opt TEXT,
  pid_mode TEXT,
  extra_hosts TEXT,
  cmd TEXT,
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (host_id, name),
  UNIQUE (host_id, container_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_port (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  private_port INTEGER NOT NULL,
  public_port INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'tcp',
  UNIQUE (private_port, public_port, type, container_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_label (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  \`key\` TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  UNIQUE (\`key\`, container_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_env (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  var_name TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  UNIQUE (var_name, container_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_log_driver_option (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  option_name TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  UNIQUE (option_name, container_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_mount (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  volume_id INTEGER NOT NULL REFERENCES plugin_docker_volume(id) ON DELETE RESTRICT,
  source TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  UNIQUE (container_id, source, volume_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_bind (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  host_path TEXT NOT NULL,
  container_path TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  UNIQUE (container_id, container_path, host_path)
);

CREATE TABLE IF NOT EXISTS plugin_docker_network_setting (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  network_id INTEGER NOT NULL REFERENCES plugin_docker_network(id) ON DELETE RESTRICT,
  UNIQUE (container_id, network_id)
);

CREATE TABLE IF NOT EXISTS plugin_docker_device (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  host_path TEXT NOT NULL,
  container_path TEXT NOT NULL,
  UNIQUE (container_id, container_path, host_path)
);

CREATE TABLE IF NOT EXISTS plugin_docker_sysctl (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  \`key\` TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  UNIQUE (\`key\`, container_id)
)
`;

const mariadb = `
CREATE TABLE IF NOT EXISTS plugin_docker_host (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  endpoint VARCHAR(1024) NOT NULL,
  name VARCHAR(255) NOT NULL UNIQUE,
  state VARCHAR(32) NOT NULL DEFAULT 'created',
  netbox_base_url VARCHAR(1024),
  agent_version VARCHAR(32),
  docker_api_version VARCHAR(32),
  operation VARCHAR(32) NOT NULL DEFAULT 'none',
  custom_fields JSON,
  created DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  last_updated DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_registry (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  host_id BIGINT NOT NULL,
  name VARCHAR(255) NOT NULL,
  serveraddress VARCHAR(200) NOT NULL,
  username VARCHAR(2048),
  password VARCHAR(512),
  email VARCHAR(512),
  custom_fields JSON,
  created DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  last_updated DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE KEY uq_registry_host_name (host_id, name),
  FOREIGN KEY (host_id) REFERENCES plugin_docker_host(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_volume (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  host_id BIGINT NOT NULL,
  name VARCHAR(255) NOT NULL,
  max_size INT,
  driver VARCHAR(32) NOT NULL DEFAULT 'local',
  custom_fields JSON,
  created DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  last_updated DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE KEY uq_volume_host_name (host_id, name),
  FOREIGN KEY (host_id) REFERENCES plugin_docker_host(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_network (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  host_id BIGINT NOT NULL,
  name VARCHAR(255) NOT NULL,
  driver VARCHAR(32),
  network_id VARCHAR(128),
  state VARCHAR(32) NOT NULL DEFAULT 'creating',
  custom_fields JSON,
  created DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  last_updated DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE KEY uq_network_host_name (host_id, name),
  UNIQUE KEY uq_network_host_nid (host_id, network_id),
  FOREIGN KEY (host_id) REFERENCES plugin_docker_host(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_image (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  host_id BIGINT NOT NULL,
  registry_id BIGINT NOT NULL,
  name VARCHAR(255) NOT NULL,
  version VARCHAR(256) NOT NULL DEFAULT 'latest',
  size INT NOT NULL DEFAULT 0,
  image_id VARCHAR(128),
  digest VARCHAR(512),
  custom_fields JSON,
  created DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  last_updated DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE KEY uq_image_h_r_n_v (host_id, registry_id, name, version),
  UNIQUE KEY uq_image_host_iid (host_id, image_id),
  FOREIGN KEY (host_id) REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  FOREIGN KEY (registry_id) REFERENCES plugin_docker_registry(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_container (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  host_id BIGINT NOT NULL,
  image_id BIGINT NOT NULL,
  name VARCHAR(255) NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'none',
  status VARCHAR(1024),
  container_id VARCHAR(128),
  operation VARCHAR(32) NOT NULL DEFAULT 'create',
  hostname VARCHAR(256),
  restart_policy VARCHAR(32) NOT NULL DEFAULT 'no',
  cap_add JSON,
  cap_drop JSON,
  log_driver VARCHAR(32),
  sec_opt JSON,
  pid_mode VARCHAR(512),
  extra_hosts JSON,
  cmd JSON,
  custom_fields JSON,
  created DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  last_updated DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE KEY uq_container_host_name (host_id, name),
  UNIQUE KEY uq_container_host_cid (host_id, container_id),
  FOREIGN KEY (host_id) REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  FOREIGN KEY (image_id) REFERENCES plugin_docker_image(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_port (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  private_port INT NOT NULL,
  public_port INT NOT NULL,
  type VARCHAR(3) NOT NULL DEFAULT 'tcp',
  UNIQUE KEY uq_port (private_port, public_port, type, container_id),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_label (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  \`key\` VARCHAR(255) NOT NULL,
  value VARCHAR(4095) NOT NULL DEFAULT '',
  UNIQUE KEY uq_label (\`key\`, container_id),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_env (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  var_name VARCHAR(255) NOT NULL,
  value VARCHAR(32768) NOT NULL DEFAULT '',
  UNIQUE KEY uq_env (var_name, container_id),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_log_driver_option (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  option_name VARCHAR(255) NOT NULL,
  value VARCHAR(4096) NOT NULL DEFAULT '',
  UNIQUE KEY uq_ldo (option_name, container_id),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_mount (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  volume_id BIGINT NOT NULL,
  source VARCHAR(1024) NOT NULL,
  read_only TINYINT(1) NOT NULL DEFAULT 0,
  UNIQUE KEY uq_mount (container_id, source, volume_id),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  FOREIGN KEY (volume_id) REFERENCES plugin_docker_volume(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_bind (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  host_path VARCHAR(1024) NOT NULL,
  container_path VARCHAR(1024) NOT NULL,
  read_only TINYINT(1) NOT NULL DEFAULT 0,
  UNIQUE KEY uq_bind (container_id, container_path, host_path),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_network_setting (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  network_id BIGINT NOT NULL,
  UNIQUE KEY uq_netset (container_id, network_id),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE,
  FOREIGN KEY (network_id) REFERENCES plugin_docker_network(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_device (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  host_path VARCHAR(1024) NOT NULL,
  container_path VARCHAR(1024) NOT NULL,
  UNIQUE KEY uq_device (container_id, container_path, host_path),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS plugin_docker_sysctl (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  container_id BIGINT NOT NULL,
  \`key\` VARCHAR(255) NOT NULL,
  value VARCHAR(4095) NOT NULL DEFAULT '',
  UNIQUE KEY uq_sysctl (\`key\`, container_id),
  FOREIGN KEY (container_id) REFERENCES plugin_docker_container(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

export const INITIAL_MIGRATION: PluginMigration = { version: '0001_initial', sqlite, mariadb };

// Tie a Docker host onto the core inventory: a docker engine runs on exactly one
// machine, which is either a physical Device or a VirtualMachine (mutually exclusive,
// both nullable). ON DELETE SET NULL — removing the inventory row orphans the host,
// it doesn't cascade-delete the docker records.
// dcim_device has a UUID string PK (TEXT / VARCHAR(36)); virtualization_virtual_machine
// has an integer PK — the two scope columns must match their referenced id types.
const scopeSqlite = `
ALTER TABLE plugin_docker_host ADD COLUMN device_id TEXT REFERENCES dcim_device(id) ON DELETE SET NULL;
ALTER TABLE plugin_docker_host ADD COLUMN virtual_machine_id INTEGER REFERENCES virtualization_virtual_machine(id) ON DELETE SET NULL
`;

const scopeMariadb = `
ALTER TABLE plugin_docker_host
  ADD COLUMN device_id VARCHAR(36) NULL,
  ADD COLUMN virtual_machine_id BIGINT NULL;
ALTER TABLE plugin_docker_host
  ADD CONSTRAINT fk_docker_host_device FOREIGN KEY (device_id)
    REFERENCES dcim_device(id) ON DELETE SET NULL;
ALTER TABLE plugin_docker_host
  ADD CONSTRAINT fk_docker_host_vm FOREIGN KEY (virtual_machine_id)
    REFERENCES virtualization_virtual_machine(id) ON DELETE SET NULL
`;

export const HOST_SCOPE_MIGRATION: PluginMigration = {
  version: '0002_host_scope',
  sqlite: scopeSqlite,
  mariadb: scopeMariadb,
};

// A static API token minted for the host on creation and handed to the agent via the
// "[Docker] Add host" webhook. Kept as a plain column (not a FK) so the migration runs
// even on minimal deploys that haven't applied the core auth_token table; the token's
// lifecycle is managed in code (minted on host create, revoked on host delete).
const tokenSqlite = `
ALTER TABLE plugin_docker_host ADD COLUMN token_id INTEGER
`;
const tokenMariadb = `
ALTER TABLE plugin_docker_host ADD COLUMN token_id BIGINT NULL
`;

export const HOST_TOKEN_MIGRATION: PluginMigration = {
  version: '0003_host_token',
  sqlite: tokenSqlite,
  mariadb: tokenMariadb,
};

// The public keys found in the authorized_keys file the agent of a VM manages: what paashup
// last read from the agent, not a desired state. A key matching an SSH key of the catalog
// (same fingerprint) points to it; the others ("unknown", added on the machine) don't.
const sshKeySqlite = `
CREATE TABLE IF NOT EXISTS plugin_docker_vm_ssh_key (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  virtual_machine_id INTEGER NOT NULL REFERENCES virtualization_virtual_machine(id) ON DELETE CASCADE,
  ssh_key_id INTEGER REFERENCES virtualization_ssh_key(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  account TEXT,
  key_type TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  comment TEXT,
  options TEXT,
  public_key TEXT NOT NULL,
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (virtual_machine_id, fingerprint)
)
`;
const sshKeyMariadb = `
CREATE TABLE IF NOT EXISTS plugin_docker_vm_ssh_key (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  virtual_machine_id BIGINT NOT NULL,
  ssh_key_id BIGINT NULL,
  name VARCHAR(255) NOT NULL,
  account VARCHAR(255),
  key_type VARCHAR(64) NOT NULL,
  fingerprint VARCHAR(128) NOT NULL,
  comment VARCHAR(1024),
  options TEXT,
  public_key TEXT NOT NULL,
  custom_fields JSON,
  created DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  last_updated DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE (virtual_machine_id, fingerprint),
  FOREIGN KEY (virtual_machine_id) REFERENCES virtualization_virtual_machine(id) ON DELETE CASCADE,
  FOREIGN KEY (ssh_key_id) REFERENCES virtualization_ssh_key(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

export const VM_SSH_KEY_MIGRATION: PluginMigration = {
  version: '0004_vm_ssh_key',
  sqlite: sshKeySqlite,
  mariadb: sshKeyMariadb,
};

// Optional per-container resource limits, ported from the agent's 2.1.0 "add cpu and
// memory limit" feature: memory_limit (bytes, → Docker HostConfig.Memory) and cpu_limit
// (CPU cores, → HostConfig.NanoCpus). Both default to 0 (unlimited), matching the agent's
// contract — it applies them only on create/recreate and treats 0/omitted as unlimited.
const resourceLimitsSqlite = `
ALTER TABLE plugin_docker_container ADD COLUMN memory_limit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plugin_docker_container ADD COLUMN cpu_limit REAL NOT NULL DEFAULT 0
`;
const resourceLimitsMariadb = `
ALTER TABLE plugin_docker_container
  ADD COLUMN memory_limit BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN cpu_limit DOUBLE NOT NULL DEFAULT 0
`;

export const CONTAINER_RESOURCE_LIMITS_MIGRATION: PluginMigration = {
  version: '0005_container_resource_limits',
  sqlite: resourceLimitsSqlite,
  mariadb: resourceLimitsMariadb,
};

// The CA certificate pinned for an https agent, trust-on-first-use (see tls.ts). Plain
// column, not a registered table field: like token_id, it's sensitive and managed in code,
// never exposed through the generic serializer/CRUD.
const hostCaPinSqlite = `
ALTER TABLE plugin_docker_host ADD COLUMN ca_pem TEXT
`;
const hostCaPinMariadb = `
ALTER TABLE plugin_docker_host ADD COLUMN ca_pem TEXT NULL
`;

export const HOST_CA_PIN_MIGRATION: PluginMigration = {
  version: '0006_host_ca_pin',
  sqlite: hostCaPinSqlite,
  mariadb: hostCaPinMariadb,
};

// max_size defaults to 0 ("unlimited", the agent's own convention) instead of NULL: a NULL
// volume, synced back to the agent by the "[Docker] Add/Modify volume" webhook, fails the
// agent's strict "non-negative integer" check on data it sent paashup moments earlier.
// SQLite has no ALTER COLUMN, so the table is rebuilt (same columns, max_size NOT NULL
// DEFAULT 0); existing NULLs are backfilled to 0 first (MariaDB: UPDATE then MODIFY COLUMN).
const volumeMaxSizeDefaultSqlite = `
UPDATE plugin_docker_volume SET max_size = 0 WHERE max_size IS NULL;

CREATE TABLE plugin_docker_volume__new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  max_size INTEGER NOT NULL DEFAULT 0,
  driver TEXT NOT NULL DEFAULT 'local',
  custom_fields TEXT,
  created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_updated TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (host_id, name)
);

INSERT INTO plugin_docker_volume__new SELECT * FROM plugin_docker_volume;
DROP TABLE plugin_docker_volume;
ALTER TABLE plugin_docker_volume__new RENAME TO plugin_docker_volume
`;
const volumeMaxSizeDefaultMariadb = `
UPDATE plugin_docker_volume SET max_size = 0 WHERE max_size IS NULL;
ALTER TABLE plugin_docker_volume MODIFY COLUMN max_size INT NOT NULL DEFAULT 0
`;

export const VOLUME_MAX_SIZE_DEFAULT_MIGRATION: PluginMigration = {
  version: '0007_volume_max_size_default',
  sqlite: volumeMaxSizeDefaultSqlite,
  mariadb: volumeMaxSizeDefaultMariadb,
};

// Mirrors Network.state ('creating'/'created'): without it, every volume the agent
// reports during a full inventory resync is inserted as a brand-new row, re-firing the
// "[Docker] Add volume" webhook and making the agent try to recreate an already-existing
// Docker volume. The agent now skips creation when the incoming row already carries
// state 'created' (sent by its own sync), so this column must exist for that check to work.
const volumeStateSqlite = `
ALTER TABLE plugin_docker_volume ADD COLUMN state TEXT NOT NULL DEFAULT 'creating'
`;
const volumeStateMariadb = `
ALTER TABLE plugin_docker_volume ADD COLUMN state VARCHAR(32) NOT NULL DEFAULT 'creating'
`;

export const VOLUME_STATE_MIGRATION: PluginMigration = {
  version: '0008_volume_state',
  sqlite: volumeStateSqlite,
  mariadb: volumeStateMariadb,
};

// The IP range (CIDR) requested for the network, ported from the agent's
// feat/network-range: a user can set it on create so the agent passes it to Docker as
// IPAM.Config[0].Subnet, and the agent reports back the Subnet Docker actually assigned
// (from the engine's IPAM.Config) on every sync, whether or not one was requested.
const networkSubnetSqlite = `
ALTER TABLE plugin_docker_network ADD COLUMN subnet TEXT
`;
const networkSubnetMariadb = `
ALTER TABLE plugin_docker_network ADD COLUMN subnet VARCHAR(64) NULL
`;

export const NETWORK_SUBNET_MIGRATION: PluginMigration = {
  version: '0009_network_subnet',
  sqlite: networkSubnetSqlite,
  mariadb: networkSubnetMariadb,
};

// Container healthcheck: `healthcheck` is the configured test ({test, interval, timeout,
// retries, start_period}, seconds
const containerHealthcheckSqlite = `
ALTER TABLE plugin_docker_container ADD COLUMN healthcheck TEXT;
ALTER TABLE plugin_docker_container ADD COLUMN health_status TEXT NOT NULL DEFAULT 'none'
`;
const containerHealthcheckMariadb = `
ALTER TABLE plugin_docker_container
  ADD COLUMN healthcheck JSON,
  ADD COLUMN health_status VARCHAR(32) NOT NULL DEFAULT 'none'
`;

export const CONTAINER_HEALTHCHECK_MIGRATION: PluginMigration = {
  version: '0010_container_healthcheck',
  sqlite: containerHealthcheckSqlite,
  mariadb: containerHealthcheckMariadb,
};

const volumeBackupSqlite = `
CREATE TABLE IF NOT EXISTS plugin_docker_volume_backup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id INTEGER NOT NULL REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  volume_id INTEGER REFERENCES plugin_docker_volume(id) ON DELETE SET NULL,
  backup_id TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
)
`;
const volumeBackupMariadb = `
CREATE TABLE IF NOT EXISTS plugin_docker_volume_backup (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  host_id BIGINT NOT NULL,
  volume_id BIGINT,
  backup_id VARCHAR(64) NOT NULL,
  url VARCHAR(2048) NOT NULL,
  created_at VARCHAR(64) NOT NULL,
  expires_at VARCHAR(64) NOT NULL,
  FOREIGN KEY (host_id) REFERENCES plugin_docker_host(id) ON DELETE CASCADE,
  FOREIGN KEY (volume_id) REFERENCES plugin_docker_volume(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

export const VOLUME_BACKUP_MIGRATION: PluginMigration = {
  version: '0011_volume_backup',
  sqlite: volumeBackupSqlite,
  mariadb: volumeBackupMariadb,
};

const volumeBackupNameSqlite = `
ALTER TABLE plugin_docker_volume_backup ADD COLUMN volume_name TEXT;

UPDATE plugin_docker_volume_backup
SET volume_name = (
  SELECT name FROM plugin_docker_volume WHERE plugin_docker_volume.id = plugin_docker_volume_backup.volume_id
)
WHERE volume_id IS NOT NULL
`;
const volumeBackupNameMariadb = `
ALTER TABLE plugin_docker_volume_backup ADD COLUMN volume_name VARCHAR(255);

UPDATE plugin_docker_volume_backup b
JOIN plugin_docker_volume v ON v.id = b.volume_id
SET b.volume_name = v.name
`;

export const VOLUME_BACKUP_NAME_MIGRATION: PluginMigration = {
  version: '0012_volume_backup_name',
  sqlite: volumeBackupNameSqlite,
  mariadb: volumeBackupNameMariadb,
};

const volumeUsageBytesSqlite = `
ALTER TABLE plugin_docker_volume ADD COLUMN usage_bytes INTEGER
`;
const volumeUsageBytesMariadb = `
ALTER TABLE plugin_docker_volume ADD COLUMN usage_bytes BIGINT NULL
`;

export const VOLUME_USAGE_BYTES_MIGRATION: PluginMigration = {
  version: '0013_volume_usage_bytes',
  sqlite: volumeUsageBytesSqlite,
  mariadb: volumeUsageBytesMariadb,
};
