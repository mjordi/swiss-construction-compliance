CREATE TABLE profiles (
  id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
  full_name TEXT, company TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TRIGGER new_profile AFTER INSERT ON user BEGIN
  INSERT INTO profiles(id, full_name) VALUES (NEW.id, NEW.name);
END;

CREATE TABLE cases (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  project_name TEXT NOT NULL CHECK(length(trim(project_name)) BETWEEN 1 AND 200),
  canton TEXT NOT NULL CHECK(length(canton)=2),
  contract_date TEXT NOT NULL CHECK(date(contract_date) IS contract_date),
  discovery_date TEXT NOT NULL CHECK(date(discovery_date) IS discovery_date),
  acceptance_date TEXT CHECK(date(acceptance_date) IS acceptance_date),
  notice_recipient_name TEXT CHECK(length(trim(notice_recipient_name)) BETWEEN 1 AND 200),
  notice_recipient_address TEXT CHECK(length(trim(notice_recipient_address)) BETWEEN 1 AND 1000),
  defect_statement TEXT CHECK(length(trim(defect_statement)) BETWEEN 1 AND 4000),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','review','archived')),
  checklist TEXT NOT NULL DEFAULT '{"defectDocumented":false,"evidenceAttached":false,"noticeDrafted":false,"calendarReminderExported":false}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(user_id,id)
);
CREATE TABLE protocols (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  case_id TEXT REFERENCES cases(id) ON DELETE SET NULL,
  project_name TEXT NOT NULL, contractor TEXT NOT NULL, client TEXT NOT NULL,
  defect_description TEXT, signature_data TEXT NOT NULL CHECK(length(signature_data)>0),
  status TEXT NOT NULL CHECK(status='finalized'),
  finalized_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TRIGGER protocol_owner BEFORE INSERT ON protocols WHEN NEW.case_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'invalid link') WHERE NOT EXISTS (
    SELECT 1 FROM cases WHERE id=NEW.case_id AND user_id=NEW.user_id
  );
END;
CREATE INDEX protocols_owner ON protocols(user_id,finalized_at DESC,id);
CREATE VIEW protocol_register_records AS
  SELECT id,user_id,case_id,project_name,contractor,client,status,finalized_at,
    length(trim(signature_data))>0 AS signature_captured FROM protocols;

CREATE TABLE case_notice_drafts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, case_id TEXT NOT NULL,
  project_name TEXT NOT NULL CHECK(length(trim(project_name)) BETWEEN 1 AND 200),
  canton TEXT NOT NULL CHECK(length(canton)=2),
  notice_recipient_name TEXT NOT NULL CHECK(length(trim(notice_recipient_name)) BETWEEN 1 AND 200),
  notice_recipient_address TEXT NOT NULL CHECK(length(trim(notice_recipient_address)) BETWEEN 1 AND 1000),
  defect_statement TEXT NOT NULL CHECK(length(trim(defect_statement)) BETWEEN 1 AND 4000),
  contract_date TEXT NOT NULL, discovery_date TEXT NOT NULL, notice_deadline TEXT,
  regime TEXT NOT NULL CHECK(regime IN ('old','new')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(user_id,case_id) REFERENCES cases(user_id,id) ON DELETE CASCADE,
  UNIQUE(user_id,case_id,id)
);
CREATE INDEX draft_history ON case_notice_drafts(user_id,case_id,created_at DESC,id DESC);
CREATE VIEW latest_case_notice_drafts AS SELECT d.* FROM case_notice_drafts d
  WHERE d.id=(SELECT id FROM case_notice_drafts WHERE user_id=d.user_id AND case_id=d.case_id
              ORDER BY created_at DESC,id DESC LIMIT 1);

CREATE TABLE case_notice_dispatches (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, case_id TEXT NOT NULL, notice_draft_id TEXT NOT NULL,
  dispatched_at TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('registered-mail','a-mail-plus','courier','hand-delivery')),
  reference TEXT CHECK(length(trim(reference)) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(user_id,case_id,notice_draft_id) REFERENCES case_notice_drafts(user_id,case_id,id) ON DELETE CASCADE,
  UNIQUE(user_id,case_id,id)
);
CREATE TRIGGER dispatch_order BEFORE INSERT ON case_notice_dispatches BEGIN
  SELECT RAISE(ABORT,'invalid dispatch') WHERE NOT EXISTS (
    SELECT 1 FROM case_notice_drafts WHERE id=NEW.notice_draft_id
    AND julianday(NEW.dispatched_at) BETWEEN julianday(created_at) AND julianday('now')
  );
END;

CREATE TABLE case_evidence_upload_jobs (
  storage_path TEXT PRIMARY KEY, user_id TEXT NOT NULL, case_id TEXT NOT NULL,
  original_name TEXT NOT NULL CHECK(length(original_name) BETWEEN 1 AND 255),
  mime_type TEXT NOT NULL CHECK(mime_type IN ('application/pdf','image/jpeg','image/png')),
  size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 10485760),
  lease_until INTEGER NOT NULL DEFAULT (unixepoch()+3600),
  FOREIGN KEY(user_id,case_id) REFERENCES cases(user_id,id) ON DELETE CASCADE
);
CREATE TABLE case_evidence (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, case_id TEXT NOT NULL,
  storage_path TEXT NOT NULL UNIQUE, original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(user_id,case_id) REFERENCES cases(user_id,id) ON DELETE CASCADE,
  UNIQUE(user_id,case_id,id)
);
CREATE TABLE case_activity_events (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, case_id TEXT NOT NULL, evidence_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL, source_name TEXT NOT NULL, source_mime_type TEXT NOT NULL,
  source_size_bytes INTEGER NOT NULL, occurred_at TEXT NOT NULL,
  FOREIGN KEY(user_id,case_id) REFERENCES cases(user_id,id) ON DELETE CASCADE
);
CREATE TRIGGER record_upload AFTER INSERT ON case_evidence BEGIN
  INSERT INTO case_activity_events VALUES(NEW.id,NEW.user_id,NEW.case_id,NEW.id,'evidence_uploaded',
    NEW.original_name,NEW.mime_type,NEW.size_bytes,NEW.created_at);
  UPDATE cases SET checklist=json_set(checklist,'$.evidenceAttached',json('true')), updated_at=NEW.created_at
    WHERE id=NEW.case_id;
  DELETE FROM case_evidence_upload_jobs WHERE storage_path=NEW.storage_path;
END;
CREATE TABLE case_notice_dispatch_evidence (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, case_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL UNIQUE, evidence_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(user_id,case_id,dispatch_id) REFERENCES case_notice_dispatches(user_id,case_id,id) ON DELETE CASCADE,
  FOREIGN KEY(user_id,case_id,evidence_id) REFERENCES case_evidence(user_id,case_id,id) ON DELETE CASCADE
);

-- Record every R2 key before cascades, including in-flight uploads.
CREATE TABLE case_evidence_cleanup_jobs (
  case_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, storage_paths TEXT NOT NULL,
  pending_upload_paths TEXT NOT NULL, ready_at INTEGER NOT NULL
);
CREATE TRIGGER queue_cleanup BEFORE DELETE ON cases BEGIN
  INSERT INTO case_evidence_cleanup_jobs SELECT OLD.id, OLD.user_id,
    (SELECT json_group_array(storage_path) FROM (
       SELECT storage_path FROM case_evidence WHERE case_id=OLD.id UNION
       SELECT storage_path FROM case_evidence_upload_jobs WHERE case_id=OLD.id)),
    json_group_array(storage_path), coalesce(max(lease_until),0)
    FROM case_evidence_upload_jobs WHERE case_id=OLD.id;
END;

CREATE TABLE memberships (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  collaborator_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at TEXT, CHECK(owner_id<>collaborator_id)
);
CREATE UNIQUE INDEX active_grant ON memberships(owner_id,collaborator_id) WHERE revoked_at IS NULL;
CREATE TABLE membership_events (
  membership_id TEXT NOT NULL, owner_id TEXT NOT NULL, collaborator_id TEXT NOT NULL,
  event_type TEXT NOT NULL, occurred_at TEXT NOT NULL, PRIMARY KEY(membership_id,event_type)
);
CREATE TRIGGER log_grant AFTER INSERT ON memberships BEGIN
  INSERT INTO membership_events VALUES(NEW.id,NEW.owner_id,NEW.collaborator_id,'grant',NEW.granted_at);
END;
CREATE TRIGGER log_revoke AFTER UPDATE OF revoked_at ON memberships BEGIN
  INSERT INTO membership_events VALUES(NEW.id,NEW.owner_id,NEW.collaborator_id,'revoke',NEW.revoked_at);
END;
