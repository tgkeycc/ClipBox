-- 1. Track AI analysis status & retry count for daily Cron retry without infinite quota burn
ALTER TABLE items ADD COLUMN ai_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE items ADD COLUMN ai_attempts INTEGER NOT NULL DEFAULT 0;

UPDATE items
SET ai_status = 'done'
WHERE ai_summary != '' OR ai_ocr != '';

-- 2. Store image byte_size as integer so storage stats never scan BLOB pages
ALTER TABLE item_images ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0;

UPDATE item_images
SET byte_size = LENGTH(data)
WHERE byte_size = 0;

-- 3. Deduplicate any legacy colliding content_hash rows and enforce atomic uniqueness
DELETE FROM items
WHERE content_hash != ''
  AND rowid NOT IN (
    SELECT MAX(rowid) FROM items WHERE content_hash != '' GROUP BY content_hash
  );

DELETE FROM item_images
WHERE item_id NOT IN (SELECT id FROM items);

CREATE UNIQUE INDEX IF NOT EXISTS idx_items_content_hash_unique
  ON items (content_hash)
  WHERE content_hash != '';

DROP INDEX IF EXISTS idx_items_content_hash;

-- 4. Partial index for daily Cron AI retry so 0 completed rows are scanned
CREATE INDEX IF NOT EXISTS idx_items_ai_pending
  ON items (created_at DESC)
  WHERE ai_status = 'pending';
