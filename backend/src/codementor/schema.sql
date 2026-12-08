-- Version 1 baseline. Store applies subsequent migrations before opening the database.
CREATE TABLE repos (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0,
    current_snapshot TEXT,
    FOREIGN KEY (id, current_snapshot) REFERENCES snapshots(repo_id, id)
);
CREATE TABLE runs (
    seq INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    repo_id TEXT NOT NULL REFERENCES repos(id),
    generation INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'published', 'reused', 'failed')),
    snapshot_id TEXT,
    error_code TEXT,
    error_message TEXT,
    FOREIGN KEY (repo_id, snapshot_id) REFERENCES snapshots(repo_id, id)
);
CREATE INDEX runs_repo_start ON runs(repo_id, seq DESC);
CREATE INDEX runs_snapshot ON runs(repo_id, snapshot_id);
CREATE TABLE snapshots (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL REFERENCES repos(id),
    run_id TEXT UNIQUE NOT NULL REFERENCES runs(id),
    commit_id TEXT NOT NULL,
    fingerprint TEXT,
    schema_version INTEGER NOT NULL,
    policy_version INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('staging', 'published')),
    coverage TEXT,
    UNIQUE (repo_id, id)
);
CREATE UNIQUE INDEX snapshots_identity ON snapshots(repo_id, commit_id, fingerprint)
    WHERE state = 'published';
CREATE TABLE programs (
    snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    counters TEXT,
    file_count INTEGER,
    PRIMARY KEY (snapshot_id, id)
);
CREATE TABLE packages (
    snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, id),
    UNIQUE (snapshot_id, path)
);
CREATE TABLE files (
    snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    package_id TEXT,
    content_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    route_role TEXT,
    PRIMARY KEY (snapshot_id, path),
    FOREIGN KEY (snapshot_id, package_id) REFERENCES packages(snapshot_id, id)
);
CREATE INDEX files_package ON files(snapshot_id, package_id);
CREATE TABLE blobs (
    hash TEXT PRIMARY KEY,
    body BLOB NOT NULL
);
CREATE TABLE evidence (
    snapshot_id TEXT NOT NULL,
    id TEXT NOT NULL,
    path TEXT NOT NULL,
    blob_hash TEXT REFERENCES blobs(hash),
    blocked_rule TEXT,
    span TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, id),
    FOREIGN KEY (snapshot_id, path) REFERENCES files(snapshot_id, path) ON DELETE CASCADE,
    CHECK ((blob_hash IS NULL) <> (blocked_rule IS NULL))
);
CREATE INDEX evidence_blob ON evidence(blob_hash) WHERE blob_hash IS NOT NULL;
CREATE INDEX evidence_path ON evidence(snapshot_id, path);
CREATE TABLE scopes (
    snapshot_id TEXT NOT NULL,
    id TEXT NOT NULL,
    path TEXT NOT NULL,
    span TEXT NOT NULL,
    parent_id TEXT,
    owner_id TEXT,
    PRIMARY KEY (snapshot_id, id),
    FOREIGN KEY (snapshot_id, path) REFERENCES files(snapshot_id, path) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, parent_id) REFERENCES scopes(snapshot_id, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (snapshot_id, owner_id) REFERENCES symbols(snapshot_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX scopes_path ON scopes(snapshot_id, path);
CREATE INDEX scopes_parent ON scopes(snapshot_id, parent_id);
CREATE INDEX scopes_owner ON scopes(snapshot_id, owner_id);
CREATE TABLE symbols (
    snapshot_id TEXT NOT NULL,
    id TEXT NOT NULL,
    path TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    name TEXT NOT NULL,
    label TEXT NOT NULL,
    kind TEXT NOT NULL,
    position INTEGER NOT NULL,
    declared_by TEXT NOT NULL,
    route_role TEXT,
    PRIMARY KEY (snapshot_id, id),
    FOREIGN KEY (snapshot_id, path) REFERENCES files(snapshot_id, path) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, scope_id) REFERENCES scopes(snapshot_id, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (snapshot_id, declared_by) REFERENCES evidence(snapshot_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX symbols_search ON symbols(snapshot_id, name, path, position, id);
CREATE INDEX symbols_path ON symbols(snapshot_id, path);
CREATE INDEX symbols_scope ON symbols(snapshot_id, scope_id);
CREATE INDEX symbols_evidence ON symbols(snapshot_id, declared_by);
CREATE TABLE sites (
    snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    target_id TEXT,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    resolution TEXT NOT NULL,
    detail TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    line INTEGER NOT NULL,
    internal_module INTEGER NOT NULL CHECK (internal_module IN (0, 1)),
    workspace_module INTEGER NOT NULL CHECK (workspace_module IN (0, 1) AND workspace_module <= internal_module),
    conflict INTEGER NOT NULL DEFAULT 0 CHECK (conflict IN (0, 1)),
    PRIMARY KEY (snapshot_id, id),
    FOREIGN KEY (snapshot_id, path) REFERENCES files(snapshot_id, path),
    FOREIGN KEY (snapshot_id, source_id) REFERENCES symbols(snapshot_id, id),
    FOREIGN KEY (snapshot_id, target_id) REFERENCES symbols(snapshot_id, id),
    FOREIGN KEY (snapshot_id, evidence_id) REFERENCES evidence(snapshot_id, id)
);
CREATE INDEX sites_source ON sites(snapshot_id, source_id, kind, id);
CREATE INDEX sites_target ON sites(snapshot_id, target_id, kind, id) WHERE target_id IS NOT NULL;
CREATE INDEX sites_path ON sites(snapshot_id, path);
CREATE INDEX sites_evidence ON sites(snapshot_id, evidence_id);
CREATE TABLE observations (
    snapshot_id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    program_id TEXT NOT NULL,
    target_id TEXT,
    detail TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, site_id, program_id),
    FOREIGN KEY (snapshot_id, site_id) REFERENCES sites(snapshot_id, id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, program_id) REFERENCES programs(snapshot_id, id),
    FOREIGN KEY (snapshot_id, target_id) REFERENCES symbols(snapshot_id, id)
);
CREATE INDEX observations_program ON observations(snapshot_id, program_id);
CREATE INDEX observations_target ON observations(snapshot_id, target_id);
CREATE TABLE candidates (
    snapshot_id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    program_id TEXT NOT NULL,
    symbol_id TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, site_id, program_id, symbol_id),
    FOREIGN KEY (snapshot_id, site_id, program_id) REFERENCES observations(snapshot_id, site_id, program_id)
        ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, symbol_id) REFERENCES symbols(snapshot_id, id)
);
CREATE INDEX candidates_symbol ON candidates(snapshot_id, symbol_id);
CREATE TABLE diagnostics (
    snapshot_id TEXT NOT NULL,
    id TEXT NOT NULL,
    program_id TEXT NOT NULL,
    path TEXT,
    position INTEGER,
    code TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, id),
    FOREIGN KEY (snapshot_id, program_id) REFERENCES programs(snapshot_id, id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, path) REFERENCES files(snapshot_id, path) ON DELETE CASCADE
);
CREATE INDEX diagnostics_page ON diagnostics(snapshot_id, program_id, coalesce(path, ''),
    coalesce(position, -1), code, id);
CREATE INDEX diagnostics_path ON diagnostics(snapshot_id, path);
