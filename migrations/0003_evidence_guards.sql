-- Recheck status at both ends of the upload. Archiving may race a PUT.
CREATE TRIGGER active_upload BEFORE INSERT ON case_evidence_upload_jobs BEGIN
  SELECT RAISE(ABORT,'upload unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM cases WHERE id=NEW.case_id AND user_id=NEW.user_id AND status!='archived'
  ) OR EXISTS (SELECT 1 FROM case_evidence WHERE storage_path=NEW.storage_path);
END;
CREATE TRIGGER active_attachment BEFORE INSERT ON case_evidence BEGIN
  SELECT RAISE(ABORT,'case archived') WHERE NOT EXISTS (
    SELECT 1 FROM cases WHERE id=NEW.case_id AND user_id=NEW.user_id AND status!='archived'
  );
END;
CREATE INDEX pending_by_case ON case_evidence_upload_jobs(user_id,case_id);
CREATE INDEX activity_history ON case_activity_events(user_id,case_id,occurred_at DESC);
CREATE INDEX dispatch_history ON case_notice_dispatches(user_id,dispatched_at DESC,id);
CREATE INDEX dispatch_files ON case_notice_dispatch_evidence(user_id,created_at DESC,id);
CREATE INDEX evidence_history ON case_evidence(user_id,created_at DESC,id);
CREATE INDEX cleanup_owner ON case_evidence_cleanup_jobs(user_id);
