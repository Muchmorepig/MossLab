-- A location is a snapshot, not a pointer to the current file tree. Rebinding a
-- project to a different folder must not redirect historical results there.
CREATE VIEW IF NOT EXISTS current_result_location(project,kind,host,root) AS
 SELECT project,'ssh',host,root FROM project_directory
 UNION ALL SELECT project,'local','',path FROM project_storage
 UNION ALL SELECT project,'nas','',binding FROM project_nas;

CREATE TABLE IF NOT EXISTS result_location(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('ssh','local','nas')), host TEXT NOT NULL, root TEXT NOT NULL,
 UNIQUE(project,kind,host,root), UNIQUE(project,id)
);
CREATE TABLE IF NOT EXISTS result_question(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 title TEXT NOT NULL, UNIQUE(project,title), UNIQUE(project,id)
);
-- Each insert captures the entire, allowlisted source description (including
-- unknowns). The app never edits prior versions or copies the source files.
CREATE TABLE IF NOT EXISTS result_version(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 location INTEGER NOT NULL, path TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
 question_id INTEGER, sources TEXT NOT NULL,
 created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 FOREIGN KEY(project,location) REFERENCES result_location(project,id),
 FOREIGN KEY(project,question_id) REFERENCES result_question(project,id),
 UNIQUE(location,path,version)
);
CREATE INDEX IF NOT EXISTS result_project_history ON result_version(project,id);
CREATE VIEW IF NOT EXISTS result_history AS
 SELECT v.*, l.kind,l.host,l.root, COALESCE(q.title,'') AS question,
        c.project IS NOT NULL AS bound
 FROM result_version v JOIN result_location l ON l.id=v.location
 LEFT JOIN result_question q ON q.id=v.question_id
 LEFT JOIN current_result_location c ON c.project=l.project AND c.kind=l.kind
    AND c.host=l.host AND c.root=l.root;
