CREATE TABLE IF NOT EXISTS project_brief(
 project INTEGER PRIMARY KEY REFERENCES project(id), direction TEXT NOT NULL,
 plan TEXT NOT NULL, datasets TEXT NOT NULL, revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS research_document(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id), fingerprint TEXT NOT NULL,
 title TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL, body TEXT NOT NULL,
 UNIQUE(project,fingerprint)
);
CREATE TABLE IF NOT EXISTS project_hypothesis(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id),
 content TEXT NOT NULL, UNIQUE(project,content)
);
