-- Private sources and drafts stay in their owner's revisioned snapshot.
CREATE TABLE IF NOT EXISTS project_experience(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL CHECK(revision > 0),
 snapshot TEXT NOT NULL
);

-- Rebuilt in the snapshot transaction. A recipient need never load another
-- project's private notes, even when requesting suggestions during a chat.
CREATE TABLE IF NOT EXISTS experience_grant(
 recipient INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
 owner INTEGER NOT NULL REFERENCES project_experience(project) ON DELETE CASCADE,
 entry TEXT NOT NULL,
 summary TEXT NOT NULL,
 CHECK(recipient <> owner),
 PRIMARY KEY(recipient,owner,entry)
);
CREATE INDEX IF NOT EXISTS experience_owner ON experience_grant(owner);
