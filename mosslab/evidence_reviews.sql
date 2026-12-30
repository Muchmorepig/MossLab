-- Reassessment never modifies a prediction. The sequence restarts for each
-- exact hypothesis version. A snapshot includes the material labels, quotations,
-- source grouping and interpretation as they were at the time of the decision.
CREATE TABLE IF NOT EXISTS evidence_review(
 id INTEGER PRIMARY KEY,
 project INTEGER NOT NULL,
 hypothesis INTEGER NOT NULL,
 version INTEGER NOT NULL,
 seq INTEGER NOT NULL CHECK(seq > 0),
 content TEXT NOT NULL,
 token TEXT NOT NULL,
 created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 memory_revision INTEGER CHECK(memory_revision > 0),
 UNIQUE(project,id), UNIQUE(project,token),
 UNIQUE(project,hypothesis,version,seq),
 FOREIGN KEY(project,hypothesis,version)
   REFERENCES hypothesis_version(project,hypothesis,version) ON DELETE CASCADE
);

-- An unchanged submission reuses the current review. Remember its request
-- token too, in case a client retries after a different review was saved.
CREATE TABLE IF NOT EXISTS evidence_review_retry(
 project INTEGER NOT NULL,
 token TEXT NOT NULL,
 review INTEGER NOT NULL,
 PRIMARY KEY(project,token),
 FOREIGN KEY(project,review) REFERENCES evidence_review(project,id) ON DELETE CASCADE
);
CREATE VIEW IF NOT EXISTS evidence_review_request AS
 SELECT project,token,id AS review,seq-1 AS base FROM evidence_review
 UNION ALL
 SELECT q.project,q.token,q.review,r.seq AS base FROM evidence_review_retry q
 JOIN evidence_review r ON r.project=q.project AND r.id=q.review;
