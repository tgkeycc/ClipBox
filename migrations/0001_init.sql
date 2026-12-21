-- ClipBox D1 Schema (100% Free Tier, no R2 required)
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('link', 'image', 'text')),
  platform TEXT NOT NULL DEFAULT 'web',
  url TEXT,
  title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  image_mime TEXT,
  image_data BLOB,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'archived')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_status_created ON items (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_platform_created ON items (platform, created_at DESC);
