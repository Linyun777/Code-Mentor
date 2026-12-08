CREATE TABLE knowledge_units (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL REFERENCES repos(id),
    kind TEXT NOT NULL CHECK (kind IN ('entry', 'module', 'flow')),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120 AND instr(title, char(0)) = 0),
    anchor_snapshot_id TEXT NOT NULL,
    anchor_symbol_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at TEXT NOT NULL,
    UNIQUE (id, repo_id),
    FOREIGN KEY (repo_id, anchor_snapshot_id) REFERENCES snapshots(repo_id, id),
    FOREIGN KEY (anchor_snapshot_id, anchor_symbol_id) REFERENCES symbols(snapshot_id, id)
);
CREATE INDEX knowledge_units_repo ON knowledge_units(repo_id, anchor_snapshot_id, anchor_symbol_id);

CREATE TABLE claims (
    id TEXT PRIMARY KEY,
    unit_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    current_version_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    latest_review_id TEXT,
    UNIQUE (id, repo_id),
    FOREIGN KEY (unit_id, repo_id) REFERENCES knowledge_units(id, repo_id),
    FOREIGN KEY (id, current_version_id) REFERENCES claim_versions(claim_id, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (id, latest_review_id) REFERENCES reviews(claim_id, id)
);
CREATE INDEX claims_unit ON claims(unit_id);
CREATE INDEX claims_repo ON claims(repo_id);

CREATE TABLE claim_versions (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    version_no INTEGER NOT NULL CHECK (version_no > 0),
    parent_version_id TEXT CHECK ((version_no = 1) = (parent_version_id IS NULL)),
    authored_snapshot_id TEXT NOT NULL,
    text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 2000 AND instr(text, char(0)) = 0),
    created_at TEXT NOT NULL,
    UNIQUE (claim_id, id),
    UNIQUE (claim_id, version_no),
    UNIQUE (id, authored_snapshot_id),
    FOREIGN KEY (claim_id, repo_id) REFERENCES claims(id, repo_id),
    FOREIGN KEY (claim_id, parent_version_id) REFERENCES claim_versions(claim_id, id),
    FOREIGN KEY (repo_id, authored_snapshot_id) REFERENCES snapshots(repo_id, id)
);
CREATE INDEX claim_versions_baseline ON claim_versions(claim_id, authored_snapshot_id, version_no DESC);

CREATE TABLE claim_evidence (
    claim_version_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('direct_impl', 'contract', 'boundary', 'test')),
    anchor_kind TEXT NOT NULL CHECK (anchor_kind = 'symbol' OR
                                     (anchor_kind = 'site' AND role IN ('boundary', 'test'))),
    anchor_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    PRIMARY KEY (claim_version_id, role, evidence_id),
    FOREIGN KEY (claim_version_id, snapshot_id) REFERENCES claim_versions(id, authored_snapshot_id)
        DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (snapshot_id, evidence_id) REFERENCES evidence(snapshot_id, id)
);

CREATE TABLE review_batches (
    id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL REFERENCES repos(id),
    request_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    response TEXT NOT NULL,
    UNIQUE (repo_id, request_id),
    UNIQUE (id, repo_id)
);

CREATE TABLE reviews (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    claim_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    claim_version_id TEXT NOT NULL,
    reviewed_snapshot_id TEXT NOT NULL,
    previous_review_id TEXT,
    repo_generation INTEGER NOT NULL CHECK (repo_generation >= 0),
    reviewed_at TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    UNIQUE (claim_id, id),
    UNIQUE (id, reviewed_snapshot_id),
    FOREIGN KEY (claim_id, repo_id) REFERENCES claims(id, repo_id),
    FOREIGN KEY (claim_id, claim_version_id) REFERENCES claim_versions(claim_id, id),
    FOREIGN KEY (repo_id, reviewed_snapshot_id) REFERENCES snapshots(repo_id, id),
    FOREIGN KEY (claim_id, previous_review_id) REFERENCES reviews(claim_id, id),
    FOREIGN KEY (batch_id, repo_id) REFERENCES review_batches(id, repo_id)
);
CREATE INDEX reviews_claim_snapshot ON reviews(claim_id, reviewed_snapshot_id, seq DESC);
CREATE INDEX reviews_claim_version ON reviews(claim_id, claim_version_id, seq DESC);

CREATE TABLE review_evidence (
    review_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('direct_impl', 'contract', 'boundary', 'test')),
    anchor_kind TEXT NOT NULL CHECK (anchor_kind = 'symbol' OR
                                     (anchor_kind = 'site' AND role IN ('boundary', 'test'))),
    anchor_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    PRIMARY KEY (review_id, role, evidence_id),
    FOREIGN KEY (review_id, snapshot_id) REFERENCES reviews(id, reviewed_snapshot_id)
        DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (snapshot_id, evidence_id) REFERENCES evidence(snapshot_id, id)
);

-- Insert bindings first and seal the set by inserting its immutable parent.
CREATE TRIGGER claim_evidence_open BEFORE INSERT ON claim_evidence
WHEN EXISTS (SELECT 1 FROM claim_versions WHERE id=NEW.claim_version_id)
BEGIN
    SELECT RAISE(ABORT, 'Claim version bindings are immutable');
END;
CREATE TRIGGER claim_version_binding_count BEFORE INSERT ON claim_versions
WHEN (SELECT count(*) FROM claim_evidence WHERE claim_version_id=NEW.id) NOT BETWEEN 1 AND 8
BEGIN
    SELECT RAISE(ABORT, 'A claim version requires one to eight bindings');
END;
CREATE TRIGGER review_evidence_open BEFORE INSERT ON review_evidence
WHEN EXISTS (SELECT 1 FROM reviews WHERE id=NEW.review_id)
BEGIN
    SELECT RAISE(ABORT, 'Review bindings are immutable');
END;
CREATE TRIGGER review_binding_count BEFORE INSERT ON reviews
WHEN (SELECT count(*) FROM review_evidence WHERE review_id=NEW.id) NOT BETWEEN 1 AND 8
BEGIN
    SELECT RAISE(ABORT, 'A review requires one to eight bindings');
END;
