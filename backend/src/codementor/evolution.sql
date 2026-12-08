ALTER TABLE snapshots ADD COLUMN features_version INTEGER;
ALTER TABLE snapshots ADD COLUMN algorithm_version INTEGER;
ALTER TABLE snapshots ADD COLUMN file_policy_version INTEGER;
ALTER TABLE snapshots ADD COLUMN toolchain TEXT;
ALTER TABLE snapshots ADD COLUMN resolution_fingerprint TEXT;
ALTER TABLE snapshots ADD COLUMN rename_base_commit TEXT;
ALTER TABLE snapshots ADD COLUMN rename_status TEXT;

CREATE TABLE tracked_files (
    snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('100644', '100755')),
    blob_oid TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, path)
);
CREATE TABLE rename_hints (
    snapshot_id TEXT NOT NULL,
    old_path TEXT NOT NULL,
    new_path TEXT NOT NULL,
    similarity INTEGER NOT NULL CHECK (similarity BETWEEN 50 AND 100),
    PRIMARY KEY (snapshot_id, old_path, new_path),
    FOREIGN KEY (snapshot_id, new_path) REFERENCES tracked_files(snapshot_id, path) ON DELETE CASCADE
);
CREATE INDEX rename_hints_new ON rename_hints(snapshot_id, new_path);

CREATE TABLE symbol_features (
    snapshot_id TEXT NOT NULL,
    symbol_id TEXT NOT NULL,
    parent_id TEXT,
    name_hash TEXT,
    role TEXT NOT NULL,
    syntax_role TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    structure_hash TEXT NOT NULL,
    contract_syntax_hash TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, symbol_id),
    FOREIGN KEY (snapshot_id, symbol_id) REFERENCES symbols(snapshot_id, id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, parent_id) REFERENCES symbols(snapshot_id, id) ON DELETE CASCADE
);
CREATE INDEX symbol_features_parent ON symbol_features(snapshot_id, parent_id);
CREATE TABLE contract_observations (
    snapshot_id TEXT NOT NULL,
    symbol_id TEXT NOT NULL,
    program_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('syntax', 'checker')),
    PRIMARY KEY (snapshot_id, symbol_id, program_id),
    FOREIGN KEY (snapshot_id, symbol_id) REFERENCES symbol_features(snapshot_id, symbol_id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, program_id) REFERENCES programs(snapshot_id, id) ON DELETE CASCADE
);
CREATE INDEX contract_observations_program ON contract_observations(snapshot_id, program_id);
CREATE TABLE site_features (
    snapshot_id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    expression_hash TEXT NOT NULL,
    syntax_role TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, site_id),
    FOREIGN KEY (snapshot_id, site_id) REFERENCES sites(snapshot_id, id) ON DELETE CASCADE
);
