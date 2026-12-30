-- Original notebook JSON remains in project_hypothesis. These composite
-- indexes let the database enforce project isolation on every new link.
CREATE UNIQUE INDEX IF NOT EXISTS hypothesis_source_key ON project_hypothesis(project,id);
CREATE UNIQUE INDEX IF NOT EXISTS hypothesis_result_key ON result_version(project,id);

-- A root's own id is its group id. A parallel explanation may have a parent,
-- but all explanations keep the same root even if a title changes.
CREATE TABLE IF NOT EXISTS hypothesis_record(
 id INTEGER PRIMARY KEY,
 project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 root_id INTEGER, parent INTEGER, question_id INTEGER, legacy_id INTEGER,
 UNIQUE(project,id), UNIQUE(project,legacy_id),
 FOREIGN KEY(project,root_id) REFERENCES hypothesis_record(project,id),
 FOREIGN KEY(project,parent) REFERENCES hypothesis_record(project,id),
 FOREIGN KEY(project,question_id) REFERENCES result_question(project,id),
 FOREIGN KEY(project,legacy_id) REFERENCES project_hypothesis(project,id)
);
CREATE INDEX IF NOT EXISTS hypothesis_question ON hypothesis_record(project,question_id);

-- Only imported notebook entries have unknown dates and no request token.
CREATE TABLE IF NOT EXISTS hypothesis_version(
 project INTEGER NOT NULL, hypothesis INTEGER NOT NULL,
 version INTEGER NOT NULL CHECK(version>0), content TEXT NOT NULL, token TEXT,
 created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(project,hypothesis,version), UNIQUE(project,token),
 FOREIGN KEY(project,hypothesis) REFERENCES hypothesis_record(project,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS hypothesis_result(
 project INTEGER NOT NULL, hypothesis INTEGER NOT NULL, version INTEGER NOT NULL,
 position INTEGER NOT NULL, result_id INTEGER NOT NULL,
 PRIMARY KEY(project,hypothesis,version,position),
 UNIQUE(project,hypothesis,version,result_id),
 FOREIGN KEY(project,hypothesis,version) REFERENCES hypothesis_version(project,hypothesis,version) ON DELETE CASCADE,
 FOREIGN KEY(project,result_id) REFERENCES result_version(project,id)
);

-- Assemble only integer IDs here, keeping the compatibility server usable on
-- SQLite builds without JSON functions. Never resolve a file to its latest version.
CREATE VIEW IF NOT EXISTS hypothesis_history AS
 SELECT h.project,h.id,COALESCE(h.root_id,h.id) AS group_id,h.parent,h.question_id,
        h.legacy_id,l.content AS legacy_content,v.version,v.created,v.content,v.token,
        (SELECT '[' || COALESCE(group_concat(result_id),'') || ']' FROM (
            SELECT result_id FROM hypothesis_result r
            WHERE r.project=v.project AND r.hypothesis=v.hypothesis AND r.version=v.version
            ORDER BY position
        )) AS results
 FROM hypothesis_record h JOIN hypothesis_version v ON v.project=h.project AND v.hypothesis=h.id
 LEFT JOIN project_hypothesis l ON l.project=h.project AND l.id=h.legacy_id;

CREATE VIEW IF NOT EXISTS untracked_hypothesis AS
 SELECT l.project,l.id,l.content FROM project_hypothesis l
 WHERE NOT EXISTS (SELECT 1 FROM hypothesis_record h WHERE h.project=l.project AND h.legacy_id=l.id);
