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
CREATE TABLE IF NOT EXISTS terminal_figure_settings(
 id INTEGER PRIMARY KEY CHECK(id=1),
 figure_layout TEXT NOT NULL DEFAULT 'top' CHECK(figure_layout IN ('top','side','window'))
);
CREATE TABLE IF NOT EXISTS project_chat_turn(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 provider TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
 question TEXT NOT NULL, reply TEXT NOT NULL
);
-- A personal turn may echo private context. Do not replay it as ordinary history.
-- Keep only a count, never a duplicate of the selected memory text.
CREATE TABLE IF NOT EXISTS personal_chat_turn(
 turn INTEGER PRIMARY KEY REFERENCES project_chat_turn(id) ON DELETE CASCADE,
 items INTEGER NOT NULL CHECK(items BETWEEN 1 AND 6)
);
CREATE INDEX IF NOT EXISTS project_chat_page ON project_chat_turn(project,id);
-- Service addresses are immutable. Only a random Windows credential identifier
-- is stored here. Never reuse a deleted ID for messages in an old conversation.
CREATE TABLE IF NOT EXISTS chat_service(
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
 provider TEXT NOT NULL, base_url TEXT NOT NULL, credential_id TEXT UNIQUE,
 needs_key INTEGER NOT NULL DEFAULT 0 CHECK(needs_key IN (0,1))
);
CREATE TABLE IF NOT EXISTS chat_model(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 service_id INTEGER NOT NULL REFERENCES chat_service(id),
 model TEXT NOT NULL, label TEXT NOT NULL, UNIQUE(service_id,model)
);
CREATE TABLE IF NOT EXISTS project_chat_model(
 project INTEGER PRIMARY KEY REFERENCES project_chat_settings(project) ON DELETE CASCADE,
 model_id INTEGER NOT NULL REFERENCES chat_model(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS chat_default(
 id INTEGER PRIMARY KEY CHECK(id=1), model_id INTEGER NOT NULL REFERENCES chat_model(id) ON DELETE CASCADE
);
-- The originating service ID belongs to the turn, even after deleting the account.
CREATE TABLE IF NOT EXISTS chat_turn_service(
 turn INTEGER PRIMARY KEY REFERENCES project_chat_turn(id) ON DELETE CASCADE,
 service_id INTEGER NOT NULL
);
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

-- Local review drafts are kept separate from approved text and project archives.
CREATE TABLE IF NOT EXISTS project_state(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL CHECK(revision > 0), snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_history(
 id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('brief','memory')), revision INTEGER NOT NULL,
 source TEXT NOT NULL, created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 direction TEXT, plan TEXT, datasets TEXT, memory TEXT,
 UNIQUE(project,kind,revision)
);
CREATE INDEX IF NOT EXISTS project_history_page ON project_history(project,id);

-- Keep the last saved content when upgrading, without inventing prior versions.
INSERT INTO project_history(project,kind,revision,source,direction,plan,datasets)
 SELECT project,'brief',revision,'升级前的课题概况',direction,plan,datasets FROM project_brief b
 WHERE NOT EXISTS (SELECT 1 FROM project_history h
                   WHERE h.project=b.project AND h.kind='brief' AND h.revision=b.revision);
INSERT INTO project_history(project,kind,revision,source,memory)
 SELECT project,'memory',revision,'升级前的课题记忆',memory FROM project_memory m
 WHERE NOT EXISTS (SELECT 1 FROM project_history h
                   WHERE h.project=m.project AND h.kind='memory' AND h.revision=m.revision);

-- Keep turn IDs intact: service attribution, personal-memory flags and saved
-- suggestions already refer to them. Conversation IDs must never be reused by
-- a late reply from a second window after a conversation has been deleted.
SAVEPOINT conversations;
CREATE TABLE IF NOT EXISTS project_chat_conversation(
 id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 title TEXT, suggested TEXT, legacy INTEGER NOT NULL DEFAULT 0,
 activity INTEGER NOT NULL DEFAULT 0,
 updated TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS project_chat_activity ON project_chat_conversation(project,activity DESC,id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS project_chat_legacy ON project_chat_conversation(project) WHERE legacy=1;
CREATE TABLE IF NOT EXISTS chat_turn_conversation(
 turn INTEGER PRIMARY KEY REFERENCES project_chat_turn(id) ON DELETE CASCADE,
 conversation INTEGER NOT NULL REFERENCES project_chat_conversation(id)
);
CREATE INDEX IF NOT EXISTS conversation_page ON chat_turn_conversation(conversation,turn);

CREATE TRIGGER IF NOT EXISTS initial_project_conversation AFTER INSERT ON project BEGIN
 INSERT INTO project_chat_conversation(project,legacy) VALUES(NEW.id,1);
END;
INSERT INTO project_chat_conversation(project,legacy,suggested)
 SELECT p.id,1,CASE WHEN EXISTS(SELECT 1 FROM project_chat_turn t WHERE t.project=p.id) THEN '历史对话' END
 FROM project p WHERE NOT EXISTS(SELECT 1 FROM project_chat_conversation c WHERE c.project=p.id AND c.legacy=1)
 AND (NOT EXISTS(SELECT 1 FROM project_chat_conversation c WHERE c.project=p.id)
      OR EXISTS(SELECT 1 FROM project_chat_turn t LEFT JOIN chat_turn_conversation m ON m.turn=t.id
                WHERE t.project=p.id AND m.turn IS NULL));
INSERT INTO chat_turn_conversation(turn,conversation)
 SELECT t.id,c.id FROM project_chat_turn t JOIN project_chat_conversation c ON c.project=t.project AND c.legacy=1
 WHERE NOT EXISTS(SELECT 1 FROM chat_turn_conversation m WHERE m.turn=t.id);

CREATE VIEW IF NOT EXISTS project_chat_list AS
 SELECT c.id,c.project,COALESCE(c.title,c.suggested,'新对话') AS title,c.updated,c.activity,
        (SELECT count(*) FROM chat_turn_conversation m WHERE m.conversation=c.id) AS count
 FROM project_chat_conversation c;

-- A stable activity order even if several requests share the same millisecond.
CREATE TRIGGER IF NOT EXISTS touch_project_conversation AFTER UPDATE OF title,suggested ON project_chat_conversation BEGIN
 UPDATE project_chat_conversation SET updated=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  activity=(SELECT max(activity)+1 FROM project_chat_conversation WHERE project=NEW.project)
  WHERE id=NEW.id;
END;
RELEASE conversations;
