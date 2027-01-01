-- The agenda is project-local. Adding it never imports a document or writes
-- a research decision. Source projections are read in the same transaction.
CREATE TABLE IF NOT EXISTS project_agenda(
 project INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL CHECK(revision > 0),
 snapshot TEXT NOT NULL CHECK(length(CAST(snapshot AS BLOB)) <= 4194304)
);

-- Avoid JSON1 dependencies on the compatibility server. Never join the file
-- location, original binary, chat or personal tables to these projections.
CREATE VIEW IF NOT EXISTS agenda_result AS
 SELECT r.project,r.id,r.path,r.version,r.created,r.question_id,
        COALESCE(q.title,'') AS question,r.sources,
        NOT EXISTS(SELECT 1 FROM result_version n WHERE n.location=r.location
                   AND n.path=r.path AND n.version>r.version) AS latest
 FROM result_version r LEFT JOIN result_question q ON q.project=r.project AND q.id=r.question_id;

CREATE VIEW IF NOT EXISTS agenda_hypothesis AS
 SELECT h.project,h.id,h.version,h.created,h.group_id,h.question_id,h.legacy_id,h.content,h.results,
        NOT EXISTS(SELECT 1 FROM hypothesis_version n WHERE n.project=h.project
                   AND n.hypothesis=h.id AND n.version>h.version) AS latest
 FROM hypothesis_history h;

CREATE VIEW IF NOT EXISTS agenda_review AS
 SELECT r.project,r.id,r.hypothesis,r.version,r.seq,r.content,r.created,
        NOT EXISTS(SELECT 1 FROM evidence_review n WHERE n.project=r.project AND n.hypothesis=r.hypothesis
                   AND n.version=r.version AND n.seq>r.seq) AS latest,
        NOT EXISTS(SELECT 1 FROM hypothesis_version n WHERE n.project=r.project
                   AND n.hypothesis=r.hypothesis AND n.version>r.version) AS current
 FROM evidence_review r;

-- The importer stores an abstract and the open full text as distinct records.
-- A shared DOI or Europe PMC article URL still describes the same paper.
CREATE VIEW IF NOT EXISTS agenda_paper AS
 SELECT project,id,title,source,scope,substr(body,1,3001) AS excerpt,
        CASE WHEN lower(source) LIKE 'https://doi.org/10.%/%'
               OR lower(source) LIKE 'https://europepmc.org/article/%/%'
             THEN 'paper:' || lower(source) ELSE 'paper:' || id END AS source_group
 FROM research_document;
