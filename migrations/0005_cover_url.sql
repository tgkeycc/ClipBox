-- Add cover_url for link preview thumbnails
ALTER TABLE items ADD COLUMN cover_url TEXT NOT NULL DEFAULT '';
