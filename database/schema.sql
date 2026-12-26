-- Callink Complete PostgreSQL Schema

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Users table (Google OAuth exclusive)
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  google_id VARCHAR(255) UNIQUE NOT NULL,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  username VARCHAR(50) UNIQUE NOT NULL,
  avatar_url TEXT,
  bio VARCHAR(300) NOT NULL DEFAULT '',
  post_edit_date DATE,
  post_edit_count INTEGER NOT NULL DEFAULT 0 CHECK (post_edit_count >= 0),
  name_updated_at TIMESTAMPTZ,
  username_updated_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- User relationships table (persistent state separate from conversations)
CREATE TABLE IF NOT EXISTS user_relationships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pair_key VARCHAR(100) UNIQUE NOT NULL,
  user_one_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_two_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'blocked')),
  initiator_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_by UUID REFERENCES users(id) ON DELETE SET NULL,
  pending_message_count INTEGER NOT NULL DEFAULT 0,
  pending_char_count INTEGER NOT NULL DEFAULT 0,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Conversations table (supports private 1-to-1 and extensible group chats)
CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type VARCHAR(20) NOT NULL DEFAULT 'private' CHECK (type IN ('private', 'group')),
  name VARCHAR(120),
  description TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  direct_key VARCHAR(100),
  relationship_id UUID REFERENCES user_relationships(id) ON DELETE SET NULL,
  request_status VARCHAR(20) NOT NULL DEFAULT 'accepted' CHECK (request_status IN ('pending', 'accepted', 'rejected')),
  request_initiator_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Conversation participants table
CREATE TABLE IF NOT EXISTS conversation_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(20) NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  is_muted BOOLEAN NOT NULL DEFAULT FALSE,
  is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
  history_cleared_at TIMESTAMPTZ,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_read_at TIMESTAMPTZ,
  UNIQUE (conversation_id, user_id)
);

-- Messages table
CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reply_to_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  message_type VARCHAR(20) NOT NULL DEFAULT 'text' CHECK (message_type IN ('text', 'image', 'file', 'voice', 'system')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS voice_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime_type VARCHAR(100) NOT NULL,
  byte_size INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  waveform JSONB NOT NULL DEFAULT '[]'::jsonb,
  audio_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS message_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(120) NOT NULL,
  byte_size INTEGER NOT NULL,
  attachment_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_push_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token VARCHAR(255) NOT NULL,
  platform VARCHAR(20) NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'ios', 'web')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, token)
);

-- Message statuses table (tracks per-recipient delivery and read state)
CREATE TABLE IF NOT EXISTS message_statuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'delivered', 'read')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (message_id, user_id)
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_name_lower ON users (LOWER(name));
CREATE INDEX IF NOT EXISTS idx_user_relationships_status ON user_relationships (status);
CREATE INDEX IF NOT EXISTS idx_user_relationships_user_one ON user_relationships (user_one_id);
CREATE INDEX IF NOT EXISTS idx_user_relationships_user_two ON user_relationships (user_two_id);
CREATE INDEX IF NOT EXISTS idx_conversations_type ON conversations (type);
CREATE INDEX IF NOT EXISTS idx_conversations_direct_key ON conversations (direct_key);
CREATE INDEX IF NOT EXISTS idx_conversations_relationship_id ON conversations (relationship_id);
CREATE INDEX IF NOT EXISTS idx_conversations_request_status ON conversations (request_status);
CREATE INDEX IF NOT EXISTS idx_conversation_participants_user_id ON conversation_participants (user_id);
CREATE INDEX IF NOT EXISTS idx_conversation_participants_conversation_id ON conversation_participants (conversation_id);
CREATE INDEX IF NOT EXISTS idx_conversation_participants_role ON conversation_participants (conversation_id, role);
CREATE INDEX IF NOT EXISTS idx_messages_conversation_created ON messages (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender_id ON messages (sender_id);
CREATE INDEX IF NOT EXISTS idx_message_statuses_user_status ON message_statuses (user_id, status);
CREATE INDEX IF NOT EXISTS idx_message_statuses_message_id ON message_statuses (message_id);
CREATE INDEX IF NOT EXISTS idx_voice_messages_message_id ON voice_messages (message_id);
CREATE INDEX IF NOT EXISTS idx_voice_messages_conversation_id ON voice_messages (conversation_id);
CREATE INDEX IF NOT EXISTS idx_message_attachments_message_id ON message_attachments (message_id);
CREATE INDEX IF NOT EXISTS idx_message_attachments_conversation_id ON message_attachments (conversation_id);
CREATE INDEX IF NOT EXISTS idx_device_push_tokens_user_id ON device_push_tokens (user_id);

-- Calls table (1-to-1 audio and video call history)
CREATE TABLE IF NOT EXISTS calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  caller_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  call_type VARCHAR(20) NOT NULL CHECK (call_type IN ('audio', 'video')),
  status VARCHAR(20) NOT NULL DEFAULT 'ringing' CHECK (
    status IN ('ringing', 'accepted', 'completed', 'missed', 'rejected', 'cancelled', 'failed', 'busy')
  ),
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_calls_conversation_created ON calls (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_caller_id ON calls (caller_id);
CREATE INDEX IF NOT EXISTS idx_calls_receiver_id ON calls (receiver_id);
CREATE INDEX IF NOT EXISTS idx_calls_status ON calls (status);

-- Friendship requests (Mutual requests; see migration 018)
CREATE TABLE IF NOT EXISTS friendship_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  responded_at TIMESTAMPTZ,
  recipient_read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT friendship_requests_not_self CHECK (sender_id <> recipient_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_friendship_requests_pending_pair
  ON friendship_requests (
    LEAST(sender_id::text, recipient_id::text),
    GREATEST(sender_id::text, recipient_id::text)
  )
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_friendship_requests_recipient_status
  ON friendship_requests (recipient_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_friendship_requests_sender_status
  ON friendship_requests (sender_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_friendship_requests_sender_cancelled_responded
  ON friendship_requests (sender_id, responded_at DESC)
  WHERE status = 'cancelled';

-- Mutual friendships (canonical unordered pair; see migration 018)
CREATE TABLE IF NOT EXISTS mutual_friendships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_one_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_two_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  accepted_request_id UUID REFERENCES friendship_requests(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mutual_friendships_canonical_pair CHECK (user_one_id < user_two_id),
  CONSTRAINT mutual_friendships_unique_pair UNIQUE (user_one_id, user_two_id)
);

CREATE INDEX IF NOT EXISTS idx_mutual_friendships_user_one
  ON mutual_friendships (user_one_id);

CREATE INDEX IF NOT EXISTS idx_mutual_friendships_user_two
  ON mutual_friendships (user_two_id);

-- User statuses (posts with optional media, no auto-expiration)
-- See migrations 014, 017, 022
CREATE TABLE IF NOT EXISTS user_statuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(20) NOT NULL CHECK (type IN ('text', 'image', 'video')),
  text_content TEXT,
  background_color VARCHAR(32),
  image_public_id TEXT,
  image_url TEXT,
  image_mime_type VARCHAR(120),
  image_byte_size INTEGER,
  image_data BYTEA,
  visibility VARCHAR(20) NOT NULL DEFAULT 'public' CHECK (visibility = 'public'),
  expires_at TIMESTAMPTZ,
  comment_count INTEGER NOT NULL DEFAULT 0 CHECK (comment_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_user_statuses_active_feed
  ON user_statuses (created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_statuses_user_id
  ON user_statuses (user_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_statuses_video_quota
  ON user_statuses (user_id, created_at DESC)
  WHERE type = 'video';

-- Nested post comments (see migration 027; defined before
-- notifications, which references post_comments.id)
CREATE TABLE IF NOT EXISTS post_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_comment_id UUID REFERENCES post_comments(id) ON DELETE CASCADE,
  root_comment_id UUID NOT NULL REFERENCES post_comments(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000),
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 9),
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_post_comments_post_parent_created
  ON post_comments (post_id, parent_comment_id, created_at, id);

CREATE INDEX IF NOT EXISTS idx_post_comments_post_root_created
  ON post_comments (post_id, root_comment_id, created_at, id);

CREATE INDEX IF NOT EXISTS idx_post_comments_post_top_level
  ON post_comments (post_id, created_at, id)
  WHERE parent_comment_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_post_comments_user_created
  ON post_comments (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS post_comment_mentions (
  comment_id UUID NOT NULL REFERENCES post_comments(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (comment_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_post_comment_mentions_user
  ON post_comment_mentions (user_id, created_at DESC);

-- In-app notifications (see migration 020)
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(40) NOT NULL CHECK (type IN ('status_like', 'post_comment', 'comment_reply', 'comment_mention')),
  status_id UUID REFERENCES user_statuses(id) ON DELETE CASCADE,
  comment_id UUID REFERENCES post_comments(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT notifications_not_self CHECK (recipient_id <> actor_id)
);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread_created
  ON notifications (recipient_id, created_at DESC)
  WHERE read_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_created
  ON notifications (recipient_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_status_like_unread_unique
  ON notifications (actor_id, status_id, type)
  WHERE type = 'status_like' AND read_at IS NULL AND status_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notifications_status_id
  ON notifications (status_id);

CREATE INDEX IF NOT EXISTS idx_notifications_comment_id
  ON notifications (comment_id);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_type_created
  ON notifications (recipient_id, type, created_at DESC);

-- Personalized feed support (see migration 021)
CREATE TABLE IF NOT EXISTS feed_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  interests TEXT[] NOT NULL DEFAULT '{}',
  excluded_topics TEXT[] NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feed_impressions (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  impressed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, status_id)
);

CREATE INDEX IF NOT EXISTS idx_feed_impressions_user_impressed_at
  ON feed_impressions (user_id, impressed_at DESC);

CREATE TABLE IF NOT EXISTS feed_hidden_posts (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  hidden_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, status_id)
);

CREATE INDEX IF NOT EXISTS idx_feed_hidden_posts_user_hidden_at
  ON feed_hidden_posts (user_id, hidden_at DESC);

-- Dashboard, sponsored ads and monetization (see migration 023)
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'member'
    CHECK (role IN ('admin', 'member'));

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS ad_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  budget INTEGER NOT NULL CHECK (budget > 0),
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'active', 'paused', 'completed', 'rejected', 'cancelled')
  ),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ad_campaigns_window_check CHECK (end_at > start_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_campaigns_post_live_unique
  ON ad_campaigns (post_id)
  WHERE status IN ('pending', 'active', 'paused');

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_advertiser_created
  ON ad_campaigns (advertiser_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_delivery
  ON ad_campaigns (status, start_at, end_at);

CREATE TABLE IF NOT EXISTS ad_impressions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  post_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  impressed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ad_impressions_campaign
  ON ad_impressions (campaign_id, impressed_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_impressions_user_campaign_time
  ON ad_impressions (user_id, campaign_id, impressed_at DESC);

CREATE TABLE IF NOT EXISTS ad_clicks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  post_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_clicks_user_campaign_day_unique
  ON ad_clicks (user_id, campaign_id, ((clicked_at AT TIME ZONE 'UTC')::date));

CREATE INDEX IF NOT EXISTS idx_ad_clicks_campaign
  ON ad_clicks (campaign_id, clicked_at DESC);

CREATE TABLE IF NOT EXISTS monetization_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected')
  ),
  criteria_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_monetization_requests_user_pending_unique
  ON monetization_requests (user_id)
  WHERE status = 'pending';

CREATE UNIQUE INDEX IF NOT EXISTS idx_monetization_requests_user_approved_unique
  ON monetization_requests (user_id)
  WHERE status = 'approved';

CREATE INDEX IF NOT EXISTS idx_monetization_requests_user_created
  ON monetization_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_monetization_requests_status_created
  ON monetization_requests (status, created_at DESC);

-- Monetization Active Days foreground-usage tracking (see migration 024).
-- Server-credited seconds only: sessions are opened on foreground and
-- extended by periodic heartbeats; the server credits at most a capped
-- slice of server-measured elapsed time per heartbeat, bucketed by UTC
-- calendar day. PRIMARY KEY (user_id, activity_date) prevents duplicate
-- active-day records per user per date.

CREATE TABLE IF NOT EXISTS user_activity_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'ended', 'superseded')
  ),
  credited_seconds INTEGER NOT NULL DEFAULT 0 CHECK (credited_seconds >= 0),
  last_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_activity_sessions_user_open_unique
  ON user_activity_sessions (user_id)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_user_activity_sessions_user_started
  ON user_activity_sessions (user_id, started_at DESC);

CREATE TABLE IF NOT EXISTS user_daily_active_seconds (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  activity_date DATE NOT NULL,
  credited_seconds INTEGER NOT NULL DEFAULT 0 CHECK (credited_seconds >= 0),
  qualified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, activity_date)
);

CREATE INDEX IF NOT EXISTS idx_user_daily_active_seconds_user_date
  ON user_daily_active_seconds (user_id, activity_date DESC);

-- Wallet, transaction ledger and withdrawals (see migration 024)
CREATE TABLE IF NOT EXISTS wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  balance_poisha BIGINT NOT NULL DEFAULT 0 CHECK (balance_poisha >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('credit', 'debit')),
  category VARCHAR(30) NOT NULL CHECK (
    category IN ('withdrawal', 'refund', 'admin_credit', 'ad_campaign')
  ),
  title VARCHAR(120) NOT NULL,
  amount_poisha BIGINT NOT NULL CHECK (amount_poisha > 0),
  balance_after_poisha BIGINT NOT NULL CHECK (balance_after_poisha >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'completed' CHECK (
    status IN ('pending', 'completed', 'rejected', 'failed')
  ),
  method VARCHAR(20) CHECK (method IS NULL OR method IN ('bkash', 'nagad', 'bank')),
  account_masked VARCHAR(32),
  reference_id UUID,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_created
  ON wallet_transactions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_wallet_created
  ON wallet_transactions (wallet_id, created_at DESC);

CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  transaction_id UUID REFERENCES wallet_transactions(id) ON DELETE SET NULL,
  method VARCHAR(20) NOT NULL CHECK (method IN ('bkash', 'nagad', 'bank')),
  amount_poisha BIGINT NOT NULL CHECK (amount_poisha > 0),
  account_number TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected')
  ),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_created
  ON withdrawal_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_status_created
  ON withdrawal_requests (status, created_at DESC);

-- Message performance + disappearing messages (see migration 026).
-- Read-triggered expiry: disappearing_ttl_seconds snapshots the
-- conversation setting at send time; expires_at is set only when all
-- eligible recipients have read (read_completed_at + snapshot TTL).
-- client_message_id + partial unique index make optimistic-send
-- retries idempotent; (conversation_id, created_at DESC, id DESC)
-- supports cursor pagination.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS client_message_id UUID,
  ADD COLUMN IF NOT EXISTS disappearing_ttl_seconds INTEGER
    CHECK (
      disappearing_ttl_seconds IS NULL
      OR disappearing_ttl_seconds >= 30
    ),
  ADD COLUMN IF NOT EXISTS first_read_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS read_completed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id
  ON messages (conversation_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_messages_expires_at
  ON messages (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_message_unique
  ON messages (conversation_id, sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
