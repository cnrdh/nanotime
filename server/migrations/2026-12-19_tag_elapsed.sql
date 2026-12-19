-- Exact chip elapsed counter, preserved independently of receiver time.
ALTER TABLE race_tag_signals ADD COLUMN elapsed_ns TEXT;
