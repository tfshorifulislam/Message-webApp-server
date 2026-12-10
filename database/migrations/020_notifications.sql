-- Migration 020: In-app notifications
--
-- A notification is created for a user when another user performs an
-- action of interest (currently: liking their status). Rows are historical:
-- unliking a status does not delete the notification that its like created.
-- They disappear only when the recipient, actor, or status is deleted
-- (FK cascades, consistent with the rest of the schema).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(40) NOT NULL CHECK (type IN ('status_like')),
  status_id UUID REFERENCES user_statuses(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT notifications_not_self CHECK (recipient_id <> actor_id)
);

-- Unread inbox, newest first
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread_created
  ON notifications (recipient_id, created_at DESC)
  WHERE read_at IS NULL;

-- Full inbox pagination, newest first
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_created
  ON notifications (recipient_id, created_at DESC);

-- At most one unread status_like notification per actor + status.
-- Once the owner has read it, a later re-like may notify again.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_status_like_unread_unique
  ON notifications (actor_id, status_id, type)
  WHERE type = 'status_like' AND read_at IS NULL AND status_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notifications_status_id
  ON notifications (status_id);
