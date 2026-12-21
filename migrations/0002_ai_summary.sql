-- Add AI summary and OCR text fields
ALTER TABLE items ADD COLUMN ai_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN ai_ocr TEXT NOT NULL DEFAULT '';
