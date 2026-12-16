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
CREATE TABLE IF NOT EXISTS project_chat_settings(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 provider TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_chat_turn(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 provider TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
 question TEXT NOT NULL, reply TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_chat_page ON project_chat_turn(project,id);
