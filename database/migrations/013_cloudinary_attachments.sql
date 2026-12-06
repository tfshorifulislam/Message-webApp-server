-- Migration 013: Store Cloudinary attachment metadata in message_attachments
-- Keeps attachment_data nullable for backward compatibility with existing DB-stored blobs.

ALTER TABLE message_attachments
  ALTER COLUMN attachment_data DROP NOT NULL;

ALTER TABLE message_attachments
  ADD COLUMN IF NOT EXISTS cloudinary_public_id TEXT,
  ADD COLUMN IF NOT EXISTS cloudinary_url TEXT,
  ADD COLUMN IF NOT EXISTS cloudinary_resource_type VARCHAR(20);

CREATE INDEX IF NOT EXISTS idx_message_attachments_cloudinary_public_id
  ON message_attachments (cloudinary_public_id)
  WHERE cloudinary_public_id IS NOT NULL;
