-- Add content_hash for deduplicating links, images, and text
ALTER TABLE items ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_items_content_hash ON items (content_hash);
