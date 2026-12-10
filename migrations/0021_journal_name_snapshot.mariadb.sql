-- A journal entry's assigned_object_{type,id} stops meaning anything once the object is
-- removed and re-added (a fresh id) or just loses the id to reuse elsewhere — the entry then
-- resolves to nothing, or worse, to a different object. Snapshot the object's name at write
-- time so old entries stay legible as an audit trail regardless of what happens to the id.
ALTER TABLE extras_journalentry ADD COLUMN assigned_object_name VARCHAR(255) NULL;
