-- Why a photograph was not accepted (shown to the owner under "failed attempts" in /admin).
ALTER TABLE readings ADD COLUMN rejected_code TEXT;
ALTER TABLE readings ADD COLUMN rejected_message TEXT;
