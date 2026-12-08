CREATE TABLE semantic_runs (
    seq INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    repo_id TEXT NOT NULL REFERENCES repos(id),
    preview_id TEXT NOT NULL,
    replayed_previews TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL,
    claim_id TEXT,
    claim_version_id TEXT,
    current_version_id TEXT,
    requested_base TEXT,
    base TEXT NOT NULL,
    head TEXT NOT NULL,
    display_digest TEXT NOT NULL,
    context_digest TEXT NOT NULL,
    policy_hash TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    state TEXT NOT NULL CHECK (state IN ('running', 'ready', 'fallback', 'superseded')),
    trace TEXT NOT NULL,
    card TEXT,
    citations TEXT,
    fallback_reason TEXT,
    UNIQUE (repo_id, preview_id),
    FOREIGN KEY (repo_id, base) REFERENCES snapshots(repo_id, id),
    FOREIGN KEY (repo_id, head) REFERENCES snapshots(repo_id, id),
    CHECK ((state = 'ready') = (card IS NOT NULL)),
    CHECK ((state = 'ready') = (citations IS NOT NULL)),
    CHECK ((state = 'fallback') = (fallback_reason IS NOT NULL))
);
CREATE INDEX semantic_recall ON semantic_runs (repo_id, head, requested_base, claim_id, seq DESC);
CREATE INDEX semantic_context ON semantic_runs (repo_id, context_digest, seq DESC) WHERE state IN ('running', 'ready');
CREATE INDEX semantic_replayed ON semantic_runs (repo_id) WHERE replayed_previews <> '[]';
CREATE INDEX semantic_quota ON semantic_runs (started_at);
