-- Move image BLOBs to a dedicated table so listing/searching items never scans BLOB overflow pages
CREATE TABLE IF NOT EXISTS item_images (
  item_id TEXT PRIMARY KEY,
  mime TEXT NOT NULL DEFAULT 'image/jpeg',
  data BLOB NOT NULL
);

ALTER TABLE items ADD COLUMN has_image INTEGER NOT NULL DEFAULT 0;

INSERT OR IGNORE INTO item_images (item_id, mime, data)
SELECT id, COALESCE(image_mime, 'image/jpeg'), image_data
FROM items
WHERE image_data IS NOT NULL;

UPDATE items
SET has_image = 1, image_data = NULL
WHERE image_data IS NOT NULL;
