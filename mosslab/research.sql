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
CREATE TABLE IF NOT EXISTS project_nas(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 binding TEXT NOT NULL UNIQUE, root TEXT NOT NULL, host TEXT
);
CREATE TABLE IF NOT EXISTS project_terminal_settings(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 auto_collapse INTEGER NOT NULL DEFAULT 0 CHECK(auto_collapse IN (0,1))
);
CREATE TABLE IF NOT EXISTS terminal_settings(
 id INTEGER PRIMARY KEY CHECK(id=1),
 status_bar INTEGER NOT NULL CHECK(status_bar IN (0,1))
);
CREATE TABLE IF NOT EXISTS project_chat_turn(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 provider TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
 question TEXT NOT NULL, reply TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_chat_page ON project_chat_turn(project,id);
CREATE TABLE IF NOT EXISTS storage_setting(
 id INTEGER PRIMARY KEY CHECK(id=1), base TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_storage(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 path TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, dirty INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS project_memory(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 memory TEXT NOT NULL, revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS document_archive(
 document INTEGER PRIMARY KEY REFERENCES research_document(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, extension TEXT, original BLOB
);
