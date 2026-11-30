-- M7: кто запустил совет — человек (вопрос, кнопка «разобрать») или сама система (автоматический разбор инцидента, сводка).
ALTER TABLE advice ADD COLUMN trigger text NOT NULL DEFAULT 'user' CHECK (trigger IN ('user','auto','schedule'));
UPDATE advice SET trigger = 'schedule' WHERE kind = 'summary';
CREATE INDEX advice_incident_idx ON advice (incident_id);
