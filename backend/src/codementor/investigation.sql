CREATE TABLE investigation_runs (
 id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, base TEXT NOT NULL, head TEXT NOT NULL,
 request_id TEXT NOT NULL, preview_id TEXT NOT NULL, scope_digest TEXT NOT NULL,
 scope TEXT NOT NULL, policy_hash TEXT NOT NULL, started_at TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('running','ready','partial','failed','interrupted','cancelled','superseded')),
 reason TEXT, report TEXT, usage TEXT NOT NULL DEFAULT '{}',
 UNIQUE(repo_id,request_id), UNIQUE(repo_id,preview_id), UNIQUE(repo_id,id),
 FOREIGN KEY(repo_id,base) REFERENCES snapshots(repo_id,id),
 FOREIGN KEY(repo_id,head) REFERENCES snapshots(repo_id,id)
);
CREATE TABLE investigation_events (
 run_id TEXT NOT NULL REFERENCES investigation_runs(id), seq INTEGER NOT NULL,
 event TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL,
 provider TEXT, PRIMARY KEY(run_id,seq)
);
CREATE UNIQUE INDEX investigation_terminal ON investigation_events(run_id) WHERE event='terminal';
CREATE INDEX investigation_quota ON investigation_events(created_at) WHERE event='model_sent' AND provider='deepseek';
CREATE TABLE investigation_evidence (
 repo_id TEXT NOT NULL, run_id TEXT NOT NULL, alias TEXT NOT NULL,
 snapshot_id TEXT NOT NULL, evidence_id TEXT NOT NULL, side TEXT NOT NULL CHECK(side IN ('old','new')),
 ref TEXT NOT NULL, excerpt_hash TEXT NOT NULL, excerpt_range TEXT NOT NULL, policy_hash TEXT NOT NULL,
 step INTEGER NOT NULL, delivered_turn INTEGER,
 PRIMARY KEY(run_id,alias), UNIQUE(run_id,snapshot_id,evidence_id,side,excerpt_range,excerpt_hash,policy_hash),
 FOREIGN KEY(repo_id,run_id) REFERENCES investigation_runs(repo_id,id),
 FOREIGN KEY(repo_id,snapshot_id) REFERENCES snapshots(repo_id,id),
 FOREIGN KEY(snapshot_id,evidence_id) REFERENCES evidence(snapshot_id,id)
);
