import fs from "fs";
import path from "path";
import { PoolClient } from "pg";
import {
  closeDatabasePool,
  pool,
  syncDbClockOffsetFromDbNow,
} from "../config/database";
import { getOrderedMigrationFiles } from "./migrate";

export const REQUIRED_TABLES = [
  "users",
  "user_devices",
  "device_one_time_prekeys",
  "user_relationships",
  "conversations",
  "conversation_participants",
  "messages",
  "message_reactions",
  "starred_messages",
  "voice_messages",
  "message_attachments",
  "device_push_tokens",
  "push_delivery_jobs",
  "user_reports",
  "message_statuses",
  "calls",
  "call_participants",
  "spaces",
  "space_memberships",
  "user_statuses",
  "hashtags",
  "status_hashtags",
  "status_reactions",
  "user_follows",
  "user_follow_weekly_quotas",
  "rate_limit_counters",
  "post_comments",
  "post_comment_mentions",
  "post_mentions",
  "saved_posts",
  "reposts",
  "polls",
  "poll_options",
  "poll_votes",
  "notifications",
  "feed_preferences",
  "feed_impressions",
  "feed_hidden_posts",
  "feed_feedback",
  "feed_sessions",
  "ad_campaigns",
  "ad_impressions",
  "ad_clicks",
  "monetization_requests",
  "creator_subscriptions",
  "wallets",
  "wallet_transactions",
  "withdrawal_requests",
  "payment_method_configs",
"wallet_deposit_requests",
"verification_payment_requests",
  "payment_transaction_registry",
  "schema_migrations",
] as const;

export type RequiredTableName = (typeof REQUIRED_TABLES)[number];

export interface DatabaseInitResult {
  schema: string;
  existingTables: RequiredTableName[];
  createdTables: RequiredTableName[];
  verifiedTables: RequiredTableName[];
}

const SCHEMA_STATEMENTS: ReadonlyArray<{
  table?: RequiredTableName;
  sql: string;
}> = [
  {
    sql: `CREATE EXTENSION IF NOT EXISTS pgcrypto;`,
  },
  {
    table: "users",
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        google_id VARCHAR(255) UNIQUE NOT NULL,
        name VARCHAR(120) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        username VARCHAR(50) UNIQUE NOT NULL,
        avatar_url TEXT,
        bio VARCHAR(300) NOT NULL DEFAULT '',
        post_edit_date DATE,
        post_edit_count INTEGER NOT NULL DEFAULT 0
          CHECK (post_edit_count >= 0),
        name_updated_at TIMESTAMPTZ,
        username_updated_at TIMESTAMPTZ,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        privacy_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        role VARCHAR(20) NOT NULL DEFAULT 'member'
          CHECK (role IN ('admin', 'member')),
        is_verified BOOLEAN NOT NULL DEFAULT FALSE,
        verified_until TIMESTAMPTZ,
        recent_post_timestamps TIMESTAMPTZ[] NOT NULL DEFAULT '{}'::timestamptz[],
        last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS privacy_settings JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'member'
          CHECK (role IN ('admin', 'member'));
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS verified_until TIMESTAMPTZ;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS recent_post_timestamps TIMESTAMPTZ[] NOT NULL DEFAULT '{}'::timestamptz[];
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS post_edit_date DATE;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS post_edit_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS name_updated_at TIMESTAMPTZ;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS username_updated_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS followers_count INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS following_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_post_edit_count_nonneg;
      ALTER TABLE users ADD CONSTRAINT users_post_edit_count_nonneg CHECK (post_edit_count >= 0);
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_followers_count_nonneg;
      ALTER TABLE users ADD CONSTRAINT users_followers_count_nonneg CHECK (followers_count >= 0);
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_following_count_nonneg;
      ALTER TABLE users ADD CONSTRAINT users_following_count_nonneg CHECK (following_count >= 0);
      CREATE INDEX IF NOT EXISTS idx_users_verified_until
        ON users (verified_until);
      CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (LOWER(username));
      CREATE INDEX IF NOT EXISTS idx_users_name_lower ON users (LOWER(name));
      CREATE INDEX IF NOT EXISTS idx_users_username_lower_pattern
        ON users (LOWER(username) text_pattern_ops)
        WHERE is_active = TRUE;
      CREATE INDEX IF NOT EXISTS idx_users_name_lower_pattern
        ON users (LOWER(name) text_pattern_ops)
        WHERE is_active = TRUE;
      DO $$
      DECLARE
        rec RECORD;
        base_suffix TEXT;
        candidate TEXT;
      BEGIN
        FOR rec IN
          SELECT id, username
          FROM users
          WHERE LOWER(username) NOT LIKE 'beesky.%'
        LOOP
          base_suffix := trim(both '_' from regexp_replace(lower(rec.username), '[^a-z0-9_]', '_', 'g'));
          IF length(base_suffix) < 3 THEN
            base_suffix := base_suffix || '_user';
          END IF;
          base_suffix := left(base_suffix, 30);
          candidate := 'beesky.' || base_suffix;
          IF EXISTS (
            SELECT 1 FROM users WHERE LOWER(username) = LOWER(candidate) AND id <> rec.id
          ) THEN
            candidate := 'beesky.' || left(base_suffix, 23) || '_' || substr(replace(rec.id::text, '-', ''), 1, 6);
          END IF;
          UPDATE users SET username = candidate WHERE id = rec.id;
        END LOOP;
      END $$;
    `,
  },
  {
    table: "user_devices",
    sql: `
      CREATE TABLE IF NOT EXISTS user_devices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id INTEGER NOT NULL,
        device_name VARCHAR(120) NOT NULL DEFAULT 'Web Browser',
        registration_id INTEGER NOT NULL,
        identity_key TEXT NOT NULL,
        signed_prekey_id INTEGER NOT NULL,
        signed_prekey_public TEXT NOT NULL,
        signed_prekey_signature TEXT NOT NULL,
        is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_devices_user_active ON user_devices (user_id, is_revoked);
    `,
  },
  {
    table: "device_one_time_prekeys",
    sql: `
      CREATE TABLE IF NOT EXISTS device_one_time_prekeys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id INTEGER NOT NULL,
        key_id INTEGER NOT NULL,
        public_key TEXT NOT NULL,
        consumed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, device_id, key_id)
      );
      CREATE INDEX IF NOT EXISTS idx_device_prekeys_available ON device_one_time_prekeys (user_id, device_id) WHERE consumed_at IS NULL;
    `,
  },
  {
    table: "user_relationships",
    sql: `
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
      CREATE INDEX IF NOT EXISTS idx_user_relationships_status ON user_relationships (status);
      CREATE INDEX IF NOT EXISTS idx_user_relationships_user_one ON user_relationships (user_one_id);
      CREATE INDEX IF NOT EXISTS idx_user_relationships_user_two ON user_relationships (user_two_id);
      CREATE INDEX IF NOT EXISTS idx_user_relationships_blocked_one ON user_relationships (user_one_id, user_two_id) WHERE status = 'blocked';
      CREATE INDEX IF NOT EXISTS idx_user_relationships_blocked_two ON user_relationships (user_two_id, user_one_id) WHERE status = 'blocked';
    `,
  },
  {
    table: "conversations",
    sql: `
      CREATE TABLE IF NOT EXISTS conversations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type VARCHAR(20) NOT NULL DEFAULT 'private' CHECK (type IN ('private', 'group')),
        name VARCHAR(120),
        description TEXT NOT NULL DEFAULT '',
        avatar_url TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        direct_key VARCHAR(100),
        relationship_id UUID REFERENCES user_relationships(id) ON DELETE SET NULL,
        request_status VARCHAR(20) NOT NULL DEFAULT 'accepted',
        request_initiator_id UUID REFERENCES users(id) ON DELETE SET NULL,
        disappearing_ttl_seconds INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE conversations
        DROP CONSTRAINT IF EXISTS conversations_direct_key_key;
      ALTER TABLE conversations
        ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS avatar_url TEXT,
        ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS relationship_id UUID REFERENCES user_relationships(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS request_status VARCHAR(20) NOT NULL DEFAULT 'accepted',
        ADD COLUMN IF NOT EXISTS request_initiator_id UUID REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS disappearing_ttl_seconds INTEGER;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint c
          JOIN pg_namespace n ON n.oid = c.connamespace
          WHERE c.conname = 'conversations_request_status_check'
            AND n.nspname = current_schema()
        ) THEN
          ALTER TABLE conversations
            ADD CONSTRAINT conversations_request_status_check
            CHECK (request_status IN ('pending', 'accepted', 'rejected'));
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_conversations_type ON conversations (type);
      CREATE INDEX IF NOT EXISTS idx_conversations_direct_key ON conversations (direct_key);
      CREATE INDEX IF NOT EXISTS idx_conversations_relationship_id ON conversations (relationship_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_request_status ON conversations (request_status);
    `,
  },
  {
    table: "conversation_participants",
    sql: `
      CREATE TABLE IF NOT EXISTS conversation_participants (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role VARCHAR(20) NOT NULL DEFAULT 'member',
        is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
        is_muted BOOLEAN NOT NULL DEFAULT FALSE,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
        history_cleared_at TIMESTAMPTZ,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_read_at TIMESTAMPTZ,
        UNIQUE (conversation_id, user_id)
      );
      ALTER TABLE conversation_participants
        ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'member',
        ADD COLUMN IF NOT EXISTS is_muted BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS history_cleared_at TIMESTAMPTZ;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint c
          JOIN pg_namespace n ON n.oid = c.connamespace
          WHERE c.conname = 'conversation_participants_role_check'
            AND n.nspname = current_schema()
        ) THEN
          ALTER TABLE conversation_participants
            ADD CONSTRAINT conversation_participants_role_check
            CHECK (role IN ('admin', 'member'));
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_conversation_participants_user_id ON conversation_participants (user_id);
      CREATE INDEX IF NOT EXISTS idx_conversation_participants_role ON conversation_participants (conversation_id, role);
      CREATE INDEX IF NOT EXISTS idx_conversation_participants_hidden
        ON conversation_participants (conversation_id, user_id)
        WHERE is_hidden = TRUE;
    `,
  },
  {
    table: "messages",
    sql: `
      CREATE TABLE IF NOT EXISTS messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reply_to_id UUID REFERENCES messages(id) ON DELETE SET NULL,
        content TEXT NOT NULL,
        message_type VARCHAR(20) NOT NULL DEFAULT 'text' CHECK (message_type IN ('text', 'image', 'file', 'voice', 'system')),
        is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
        pinned_by UUID REFERENCES users(id) ON DELETE SET NULL,
        pinned_at TIMESTAMPTZ,
        forwarded_from_id UUID REFERENCES messages(id) ON DELETE SET NULL,
        expires_at TIMESTAMPTZ,
        client_message_id UUID,
        disappearing_ttl_seconds INTEGER CHECK (
          disappearing_ttl_seconds IS NULL
          OR disappearing_ttl_seconds >= 30
        ),
        first_read_at TIMESTAMPTZ,
        read_completed_at TIMESTAMPTZ,
        is_encrypted BOOLEAN NOT NULL DEFAULT FALSE,
        encryption_version INTEGER,
        sender_device_id INTEGER,
        encrypted_envelopes JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      );
      ALTER TABLE messages
        DROP CONSTRAINT IF EXISTS messages_message_type_check;
      ALTER TABLE messages
        ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS pinned_by UUID REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS forwarded_from_id UUID REFERENCES messages(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS client_message_id UUID,
        ADD COLUMN IF NOT EXISTS disappearing_ttl_seconds INTEGER,
        ADD COLUMN IF NOT EXISTS first_read_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS read_completed_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS is_encrypted BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS encryption_version INTEGER,
        ADD COLUMN IF NOT EXISTS sender_device_id INTEGER,
        ADD COLUMN IF NOT EXISTS encrypted_envelopes JSONB;
      ALTER TABLE messages
        ADD CONSTRAINT messages_message_type_check
        CHECK (message_type IN ('text', 'image', 'file', 'voice', 'system'));
      CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id ON messages (conversation_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_sender_id ON messages (sender_id);
      CREATE INDEX IF NOT EXISTS idx_messages_conversation_pinned
        ON messages (conversation_id, pinned_at DESC)
        WHERE is_pinned = TRUE AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_expires_at
        ON messages (expires_at)
        WHERE expires_at IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_message_unique
        ON messages (conversation_id, sender_id, client_message_id)
        WHERE client_message_id IS NOT NULL;
    `,
  },
  {
    table: "message_reactions",
    sql: `
      CREATE TABLE IF NOT EXISTS message_reactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji VARCHAR(32) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (message_id, user_id, emoji)
      );
      CREATE INDEX IF NOT EXISTS idx_message_reactions_message_emoji
        ON message_reactions (message_id, emoji);
    `,
  },
  {
    table: "starred_messages",
    sql: `
      CREATE TABLE IF NOT EXISTS starred_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_starred_messages_user_id ON starred_messages (user_id, created_at DESC);
    `,
  },
  {
    table: "voice_messages",
    sql: `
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
      CREATE INDEX IF NOT EXISTS idx_voice_messages_conversation_id ON voice_messages (conversation_id);
    `,
  },
  {
    table: "message_attachments",
    sql: `
      CREATE TABLE IF NOT EXISTS message_attachments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        message_id UUID NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_name VARCHAR(255) NOT NULL,
        mime_type VARCHAR(120) NOT NULL,
        byte_size INTEGER NOT NULL,
        attachment_data BYTEA,
        cloudinary_public_id TEXT,
        cloudinary_url TEXT,
        cloudinary_resource_type VARCHAR(20),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE message_attachments ALTER COLUMN attachment_data DROP NOT NULL;
      ALTER TABLE message_attachments ADD COLUMN IF NOT EXISTS cloudinary_public_id TEXT;
      ALTER TABLE message_attachments ADD COLUMN IF NOT EXISTS cloudinary_url TEXT;
      ALTER TABLE message_attachments ADD COLUMN IF NOT EXISTS cloudinary_resource_type VARCHAR(20);
      CREATE INDEX IF NOT EXISTS idx_message_attachments_conversation_id ON message_attachments (conversation_id);
      CREATE INDEX IF NOT EXISTS idx_message_attachments_cloudinary_public_id ON message_attachments (cloudinary_public_id) WHERE cloudinary_public_id IS NOT NULL;
    `,
  },
  {
    table: "device_push_tokens",
    sql: `
      CREATE TABLE IF NOT EXISTS device_push_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token VARCHAR(255) NOT NULL,
        platform VARCHAR(20) NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'ios', 'web')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, token)
      );
    `,
  },
  {
    table: "push_delivery_jobs",
    sql: `
      CREATE TABLE IF NOT EXISTS push_delivery_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token VARCHAR(255) NOT NULL,
        payload JSONB NOT NULL,
        message_id UUID REFERENCES messages(id) ON DELETE CASCADE,
        dedupe_key VARCHAR(255),
        status VARCHAR(20) NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'sending', 'sent', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_error VARCHAR(255),
        provider_ticket_id VARCHAR(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_push_delivery_jobs_due
        ON push_delivery_jobs (next_attempt_at, created_at)
        WHERE status IN ('pending', 'sending');
      CREATE INDEX IF NOT EXISTS idx_push_delivery_jobs_user
        ON push_delivery_jobs (user_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_push_delivery_jobs_message_dedupe
        ON push_delivery_jobs (user_id, token, message_id)
        WHERE message_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_push_delivery_jobs_key_dedupe
        ON push_delivery_jobs (user_id, token, dedupe_key)
        WHERE dedupe_key IS NOT NULL;
    `,
  },
  {
    table: "user_reports",
    sql: `
      CREATE TABLE IF NOT EXISTS user_reports (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reported_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
        reason VARCHAR(120) NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_user_reports_reported_user ON user_reports (reported_user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_reports_reporter ON user_reports (reporter_id);
    `,
  },
  {
    table: "message_statuses",
    sql: `
      CREATE TABLE IF NOT EXISTS message_statuses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status VARCHAR(20) NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'delivered', 'read')),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (message_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_message_statuses_user_status ON message_statuses (user_id, status);
    `,
  },
  {
    table: "calls",
    sql: `
      CREATE TABLE IF NOT EXISTS calls (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        caller_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        receiver_id UUID REFERENCES users(id) ON DELETE CASCADE,
        call_type VARCHAR(20) NOT NULL CHECK (call_type IN ('audio', 'video')),
        status VARCHAR(20) NOT NULL DEFAULT 'ringing' CHECK (
          status IN ('ringing', 'accepted', 'completed', 'missed', 'rejected', 'cancelled', 'failed', 'busy')
        ),
        is_group BOOLEAN NOT NULL DEFAULT FALSE,
        started_at TIMESTAMPTZ,
        ended_at TIMESTAMPTZ,
        duration_seconds INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE calls
        ALTER COLUMN receiver_id DROP NOT NULL,
        ADD COLUMN IF NOT EXISTS is_group BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE INDEX IF NOT EXISTS idx_calls_conversation_created ON calls (conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_calls_caller_id ON calls (caller_id);
      CREATE INDEX IF NOT EXISTS idx_calls_receiver_id ON calls (receiver_id);
      CREATE INDEX IF NOT EXISTS idx_calls_status ON calls (status);
    `,
  },
  {
    table: "call_participants",
    sql: `
      CREATE TABLE IF NOT EXISTS call_participants (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        call_id UUID NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        left_at TIMESTAMPTZ,
        UNIQUE (call_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_call_participants_user_id ON call_participants (user_id);
    `,
  },
  {
    table: "spaces",
    sql: `
      CREATE TABLE IF NOT EXISTS spaces (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(60) NOT NULL,
        normalized_name VARCHAR(60) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        creator_id UUID REFERENCES users(id) ON DELETE SET NULL,
        member_count INTEGER NOT NULL DEFAULT 0 CHECK (member_count >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT spaces_normalized_name_unique UNIQUE (normalized_name)
      );
      CREATE INDEX IF NOT EXISTS idx_spaces_member_count_created
        ON spaces (member_count DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_spaces_creator_id
        ON spaces (creator_id)
        WHERE creator_id IS NOT NULL;
    `,
  },
  {
    table: "space_memberships",
    sql: `
      CREATE TABLE IF NOT EXISTS space_memberships (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT space_memberships_unique_pair UNIQUE (space_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_space_memberships_user_joined
        ON space_memberships (user_id, joined_at DESC);
      CREATE INDEX IF NOT EXISTS idx_space_memberships_space_joined
        ON space_memberships (space_id, joined_at DESC);
    `,
  },
  {
    table: "user_statuses",
    sql: `
      CREATE TABLE IF NOT EXISTS user_statuses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(20) NOT NULL CHECK (type IN ('text', 'image')),
        text_content TEXT,
        background_color VARCHAR(32),
        image_public_id TEXT,
        image_url TEXT,
        image_mime_type VARCHAR(120),
        image_byte_size INTEGER,
        visibility VARCHAR(20) NOT NULL DEFAULT 'public' CHECK (visibility = 'public'),
        expires_at TIMESTAMPTZ DEFAULT NULL,
        comment_count INTEGER NOT NULL DEFAULT 0 CHECK (comment_count >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_user_statuses_active_feed ON user_statuses (created_at DESC) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_user_statuses_user_id ON user_statuses (user_id, created_at DESC) WHERE deleted_at IS NULL;
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conrelid = 'user_statuses'::regclass
            AND conname = 'user_statuses_type_check'
            AND pg_get_constraintdef(oid) NOT LIKE '%''poll''%'
        ) THEN
          ALTER TABLE user_statuses DROP CONSTRAINT user_statuses_type_check;
          ALTER TABLE user_statuses ADD CONSTRAINT user_statuses_type_check CHECK (type IN ('text', 'image', 'video', 'audio', 'poll'));
        ELSIF NOT EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conrelid = 'user_statuses'::regclass
            AND conname = 'user_statuses_type_check'
        ) THEN
          ALTER TABLE user_statuses ADD CONSTRAINT user_statuses_type_check CHECK (type IN ('text', 'image', 'video', 'audio', 'poll'));
        END IF;
      END $$;
      ALTER TABLE user_statuses ALTER COLUMN expires_at DROP DEFAULT;
      ALTER TABLE user_statuses ALTER COLUMN expires_at DROP NOT NULL;
      ALTER TABLE user_statuses
        ADD COLUMN IF NOT EXISTS video_public_id TEXT,
        ADD COLUMN IF NOT EXISTS video_preview_public_id TEXT,
        ADD COLUMN IF NOT EXISTS video_url TEXT,
        ADD COLUMN IF NOT EXISTS video_mime_type VARCHAR(120),
        ADD COLUMN IF NOT EXISTS video_byte_size INTEGER,
        ADD COLUMN IF NOT EXISTS video_duration_seconds DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS video_width INTEGER,
        ADD COLUMN IF NOT EXISTS video_height INTEGER,
        ADD COLUMN IF NOT EXISTS audio_public_id TEXT,
        ADD COLUMN IF NOT EXISTS audio_url TEXT,
        ADD COLUMN IF NOT EXISTS audio_mime_type VARCHAR(120),
        ADD COLUMN IF NOT EXISTS audio_byte_size INTEGER,
        ADD COLUMN IF NOT EXISTS audio_duration_seconds DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS audio_waveform JSONB;
      CREATE INDEX IF NOT EXISTS idx_user_statuses_video_quota ON user_statuses (user_id, created_at DESC) WHERE type = 'video';
      CREATE INDEX IF NOT EXISTS idx_user_statuses_audio_type ON user_statuses (user_id, created_at DESC) WHERE type = 'audio';
      CREATE INDEX IF NOT EXISTS idx_user_statuses_public_type_created ON user_statuses (type, created_at DESC, id DESC) WHERE deleted_at IS NULL AND visibility = 'public';
      ALTER TABLE user_statuses
        ADD COLUMN IF NOT EXISTS comment_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE user_statuses DROP CONSTRAINT IF EXISTS user_statuses_comment_count_nonneg;
      ALTER TABLE user_statuses ADD CONSTRAINT user_statuses_comment_count_nonneg CHECK (comment_count >= 0);
      ALTER TABLE user_statuses
        ADD COLUMN IF NOT EXISTS space_id UUID REFERENCES spaces(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_user_statuses_space_created
        ON user_statuses (space_id, created_at DESC)
        WHERE space_id IS NOT NULL AND deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_user_statuses_text_fts
        ON user_statuses USING GIN (to_tsvector('simple', COALESCE(text_content, '')))
        WHERE deleted_at IS NULL AND visibility = 'public';
    `,
  },
  {
    table: "hashtags",
    sql: `
      CREATE TABLE IF NOT EXISTS hashtags (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT hashtags_name_lowercase_chk CHECK (name = LOWER(name) AND LENGTH(name) BETWEEN 1 AND 64)
      );
      CREATE INDEX IF NOT EXISTS idx_hashtags_name_pattern
        ON hashtags (name text_pattern_ops);
    `,
  },
  {
    table: "status_hashtags",
    sql: `
      CREATE TABLE IF NOT EXISTS status_hashtags (
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        hashtag_id UUID NOT NULL REFERENCES hashtags(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (status_id, hashtag_id)
      );
      CREATE INDEX IF NOT EXISTS idx_status_hashtags_hashtag_id
        ON status_hashtags (hashtag_id, status_id);
    `,
  },
  {
    table: "status_reactions",
    sql: `
      CREATE TABLE IF NOT EXISTS status_reactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reaction VARCHAR(20) NOT NULL DEFAULT 'love' CHECK (reaction = 'love'),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (status_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_status_reactions_user_created ON status_reactions (user_id, created_at DESC);
    `,
  },
  {
    table: "user_follows",
    sql: `
      CREATE TABLE IF NOT EXISTS user_follows (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        follower_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        following_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT user_follows_not_self CHECK (follower_id <> following_id),
        CONSTRAINT user_follows_unique_pair UNIQUE (follower_id, following_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_follows_follower_created
        ON user_follows (follower_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_follows_following_created
        ON user_follows (following_id, created_at DESC);
    `,
  },
  {
    table: "user_follow_weekly_quotas",
    sql: `
      CREATE TABLE IF NOT EXISTS user_follow_weekly_quotas (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        week_start TIMESTAMPTZ NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    table: "rate_limit_counters",
    sql: `
      CREATE TABLE IF NOT EXISTS rate_limit_counters (
        key TEXT PRIMARY KEY,
        total_hits INTEGER NOT NULL,
        reset_time TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_reset_time
        ON rate_limit_counters (reset_time);
    `,
  },
  {
    table: "post_comments",
    sql: `
      CREATE TABLE IF NOT EXISTS post_comments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        post_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        parent_comment_id UUID REFERENCES post_comments(id) ON DELETE CASCADE,
        root_comment_id UUID NOT NULL REFERENCES post_comments(id) ON DELETE CASCADE,
        type VARCHAR(16) NOT NULL DEFAULT 'text',
        content TEXT NOT NULL DEFAULT '',
        audio_public_id TEXT,
        audio_url TEXT,
        audio_mime_type VARCHAR(120),
        audio_byte_size INTEGER,
        audio_duration_seconds DOUBLE PRECISION,
        audio_waveform JSONB,
        depth INTEGER NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 9),
        deleted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE post_comments
        ADD COLUMN IF NOT EXISTS type VARCHAR(16) NOT NULL DEFAULT 'text',
        ADD COLUMN IF NOT EXISTS audio_public_id TEXT,
        ADD COLUMN IF NOT EXISTS audio_url TEXT,
        ADD COLUMN IF NOT EXISTS audio_mime_type VARCHAR(120),
        ADD COLUMN IF NOT EXISTS audio_byte_size INTEGER,
        ADD COLUMN IF NOT EXISTS audio_duration_seconds DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS audio_waveform JSONB;
      ALTER TABLE post_comments DROP CONSTRAINT IF EXISTS post_comments_type_check;
      ALTER TABLE post_comments
        ADD CONSTRAINT post_comments_type_check
        CHECK (type IN ('text', 'audio'));
      ALTER TABLE post_comments DROP CONSTRAINT IF EXISTS post_comments_content_check;
      ALTER TABLE post_comments
        ADD CONSTRAINT post_comments_content_check
        CHECK (
          (type = 'text' AND char_length(content) BETWEEN 1 AND 1000)
          OR (type = 'audio' AND char_length(content) <= 1000)
        );
      ALTER TABLE post_comments DROP CONSTRAINT IF EXISTS post_comments_audio_limits_check;
      ALTER TABLE post_comments
        ADD CONSTRAINT post_comments_audio_limits_check
        CHECK (
          type <> 'audio' OR (
            audio_public_id IS NOT NULL
            AND audio_url IS NOT NULL
            AND audio_byte_size > 0
            AND audio_byte_size <= 1048576
            AND audio_duration_seconds > 0
            AND audio_duration_seconds <= 30
          )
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
      CREATE INDEX IF NOT EXISTS idx_post_comments_audio_type
        ON post_comments (post_id, created_at, id)
        WHERE type = 'audio' AND deleted_at IS NULL;
    `,
  },
  {
    table: "post_comment_mentions",
    sql: `
      CREATE TABLE IF NOT EXISTS post_comment_mentions (
        comment_id UUID NOT NULL REFERENCES post_comments(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (comment_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_post_comment_mentions_user
        ON post_comment_mentions (user_id, created_at DESC);
    `,
  },
  {
    table: "post_mentions",
    sql: `
      CREATE TABLE IF NOT EXISTS post_mentions (
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (status_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_post_mentions_user
        ON post_mentions (user_id, created_at DESC);
    `,
  },
  {
    table: "saved_posts",
    sql: `
      CREATE TABLE IF NOT EXISTS saved_posts (
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, status_id)
      );
      CREATE INDEX IF NOT EXISTS idx_saved_posts_user_created
        ON saved_posts (user_id, created_at DESC, status_id DESC);
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS post_save_date DATE,
        ADD COLUMN IF NOT EXISTS post_save_count INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    table: "reposts",
    sql: `
      CREATE TABLE IF NOT EXISTS reposts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        quote_text VARCHAR(500),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, status_id)
      );
      CREATE INDEX IF NOT EXISTS idx_reposts_user_created
        ON reposts (user_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_reposts_status_id
        ON reposts (status_id);
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS post_repost_date DATE,
        ADD COLUMN IF NOT EXISTS post_repost_count INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS post_quote_repost_date DATE,
        ADD COLUMN IF NOT EXISTS post_quote_repost_count INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    table: "polls",
    sql: `
      CREATE TABLE IF NOT EXISTS polls (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        status_id UUID NOT NULL UNIQUE REFERENCES user_statuses(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        question VARCHAR(200) NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        is_closed BOOLEAN NOT NULL DEFAULT FALSE,
        closed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_polls_user_created
        ON polls (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_polls_expires_at
        ON polls (expires_at);
    `,
  },
  {
    table: "poll_options",
    sql: `
      CREATE TABLE IF NOT EXISTS poll_options (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        poll_id UUID NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        option_text VARCHAR(80) NOT NULL,
        position SMALLINT NOT NULL CHECK (position >= 0 AND position < 4),
        vote_count INTEGER NOT NULL DEFAULT 0 CHECK (vote_count >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (poll_id, position)
      );
    `,
  },
  {
    table: "poll_votes",
    sql: `
      CREATE TABLE IF NOT EXISTS poll_votes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        poll_id UUID NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        option_id UUID NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (poll_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_poll_votes_option_id
        ON poll_votes (option_id);
      CREATE INDEX IF NOT EXISTS idx_poll_votes_user_id
        ON poll_votes (user_id);
    `,
  },
  {
    table: "notifications",
    sql: `
      CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(40) NOT NULL DEFAULT 'status_like'
          CHECK (type IN ('status_like', 'post_comment', 'comment_reply', 'comment_mention', 'post_mention', 'post_repost', 'post_quote_repost')),
        status_id UUID REFERENCES user_statuses(id) ON DELETE CASCADE,
        comment_id UUID REFERENCES post_comments(id) ON DELETE CASCADE,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT notifications_not_self CHECK (recipient_id <> actor_id)
      );
      ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
      ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
        CHECK (type IN ('status_like', 'post_comment', 'comment_reply', 'comment_mention', 'post_mention', 'post_repost', 'post_quote_repost', 'follow', 'follow_back'));
      CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_follow_unread_unique
        ON notifications (recipient_id, actor_id, type)
        WHERE type IN ('follow', 'follow_back') AND read_at IS NULL;
      ALTER TABLE notifications
        ADD COLUMN IF NOT EXISTS comment_id UUID REFERENCES post_comments(id) ON DELETE CASCADE;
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
    `,
  },
  {
    table: "feed_preferences",
    sql: `
      CREATE TABLE IF NOT EXISTS feed_preferences (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        interests TEXT[] NOT NULL DEFAULT '{}',
        excluded_topics TEXT[] NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    table: "feed_impressions",
    sql: `
      CREATE TABLE IF NOT EXISTS feed_impressions (
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        impressed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, status_id)
      );
      CREATE INDEX IF NOT EXISTS idx_feed_impressions_user_impressed_at
        ON feed_impressions (user_id, impressed_at DESC);
    `,
  },
  {
    table: "feed_hidden_posts",
    sql: `
      CREATE TABLE IF NOT EXISTS feed_hidden_posts (
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        hidden_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, status_id)
      );
      CREATE INDEX IF NOT EXISTS idx_feed_hidden_posts_user_hidden_at
        ON feed_hidden_posts (user_id, hidden_at DESC);
    `,
  },
  {
    table: "feed_feedback",
    sql: `
      CREATE TABLE IF NOT EXISTS feed_feedback (
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
        author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        space_id UUID NULL REFERENCES spaces(id) ON DELETE SET NULL,
        feedback_type VARCHAR(20) NOT NULL CHECK (feedback_type IN ('not_interested', 'show_more', 'show_less')),
        topics TEXT[] NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, status_id)
      );
      CREATE INDEX IF NOT EXISTS idx_feed_feedback_user_created
        ON feed_feedback (user_id, created_at DESC);
    `,
  },
  {
    table: "feed_sessions",
    sql: `
      CREATE TABLE IF NOT EXISTS feed_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        feed_surface VARCHAR(32) NOT NULL,
        session_seed VARCHAR(128) NOT NULL,
        anchor_ms BIGINT NOT NULL,
        ordered_ids UUID[] NOT NULL DEFAULT '{}',
        feed_sources TEXT[] NOT NULL DEFAULT '{}',
        recommendation_reasons TEXT[] NOT NULL DEFAULT '{}',
        served_sponsored_ids UUID[] NOT NULL DEFAULT '{}',
        expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '2 hours',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, feed_surface, session_seed)
      );
      CREATE INDEX IF NOT EXISTS idx_feed_sessions_expires_at
        ON feed_sessions (expires_at);
    `,
  },
  {
    table: "ad_campaigns",
    sql: `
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
      CREATE INDEX IF NOT EXISTS idx_ad_campaigns_post_active
        ON ad_campaigns (post_id, start_at, end_at)
        WHERE status = 'active';
    `,
  },
  {
    table: "ad_impressions",
    sql: `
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
    `,
  },
  {
    table: "ad_clicks",
    sql: `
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
    `,
  },
  {
    table: "monetization_requests",
    sql: `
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
    `,
  },
  {
    table: "creator_subscriptions",
    sql: `
      CREATE TABLE IF NOT EXISTS creator_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        plan VARCHAR(40) NOT NULL DEFAULT 'verified_creator'
          CHECK (plan IN ('verified_creator')),
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_creator_subscriptions_expires_at
        ON creator_subscriptions (expires_at);
    `,
  },
  {
    table: "wallets",
    sql: `
      CREATE TABLE IF NOT EXISTS wallets (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        balance_poisha BIGINT NOT NULL DEFAULT 0 CHECK (balance_poisha >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    table: "wallet_transactions",
    sql: `
      CREATE TABLE IF NOT EXISTS wallet_transactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind VARCHAR(10) NOT NULL CHECK (kind IN ('credit', 'debit')),
        category VARCHAR(30) NOT NULL CHECK (
          category IN ('withdrawal', 'refund', 'admin_credit', 'ad_campaign', 'subscription', 'deposit')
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
      ALTER TABLE wallet_transactions
        DROP CONSTRAINT IF EXISTS wallet_transactions_category_check;
      ALTER TABLE wallet_transactions
        ADD CONSTRAINT wallet_transactions_category_check CHECK (
          category IN ('withdrawal', 'refund', 'admin_credit', 'ad_campaign', 'subscription', 'deposit')
        );
    `,
  },
  {
    table: "withdrawal_requests",
    sql: `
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
    `,
  },
  {
    table: "payment_method_configs",
    sql: `
      CREATE TABLE IF NOT EXISTS payment_method_configs (
        payment_method VARCHAR(20) PRIMARY KEY CHECK (
          payment_method IN ('bkash', 'nagad')
        ),
        receiver_number TEXT,
        account_type VARCHAR(20) NOT NULL DEFAULT 'personal',
        instructions TEXT,
        min_amount_poisha BIGINT CHECK (
          min_amount_poisha IS NULL OR min_amount_poisha > 0
        ),
        max_amount_poisha BIGINT CHECK (
          max_amount_poisha IS NULL OR max_amount_poisha > 0
        ),
        is_enabled BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO payment_method_configs (
        payment_method, receiver_number, account_type, instructions,
        min_amount_poisha, max_amount_poisha, is_enabled
      )
      VALUES
        (
          'bkash',
          NULL,
          'personal',
          '1. Open your bKash app
2. Tap "Send Money"
3. Enter the receiver number shown above
4. Enter the amount you want to deposit
5. Complete the transaction
6. Copy the transaction ID (TrxID)
7. Return to beeSky
8. Enter the transaction ID below and submit your request.

Important: Send the money first, then submit this form.',
          1000,
          5000000,
          false
        ),
        (
          'nagad',
          NULL,
          'personal',
          '1. Open your Nagad app
2. Tap "Send Money"
3. Enter the receiver number shown above
4. Enter the amount you want to deposit
5. Complete the transaction
6. Copy the transaction ID (TrxID)
7. Return to beeSky
8. Enter the transaction ID below and submit your request.

Important: Send the money first, then submit this form.',
          1000,
          5000000,
          false
        )
      ON CONFLICT (payment_method) DO NOTHING;
    `,
  },
  {
    table: "wallet_deposit_requests",
    sql: `
      CREATE TABLE IF NOT EXISTS wallet_deposit_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount_poisha BIGINT NOT NULL CHECK (amount_poisha > 0),
        payment_method VARCHAR(20) NOT NULL CHECK (
          payment_method IN ('bkash', 'nagad')
        ),
        transaction_id VARCHAR(64) NOT NULL UNIQUE,
        status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
          status IN ('pending', 'approved', 'rejected')
        ),
        rejection_reason TEXT,
        verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
        verified_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_wallet_deposit_requests_user_created
        ON wallet_deposit_requests (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_wallet_deposit_requests_status_created
        ON wallet_deposit_requests (status, created_at DESC);
    `,
  },
  {
    table: "verification_payment_requests",
    sql: `
      CREATE TABLE IF NOT EXISTS verification_payment_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount_poisha BIGINT NOT NULL CHECK (amount_poisha = 15000),
        payment_method VARCHAR(20) NOT NULL CHECK (
          payment_method IN ('bkash', 'nagad')
        ),
        transaction_id VARCHAR(64) NOT NULL UNIQUE,
        status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
          status IN ('pending', 'approved', 'rejected')
        ),
        rejection_reason TEXT,
        verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
        verified_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_verification_payment_requests_user_created
        ON verification_payment_requests (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_verification_payment_requests_status_created
        ON verification_payment_requests (status, created_at DESC);
      UPDATE users u
      SET verified_until = cs.expires_at
      FROM creator_subscriptions cs
      WHERE cs.user_id = u.id
        AND u.verified_until IS NULL;
    `,
  },
  {
    table: "payment_transaction_registry",
    sql: `
      CREATE TABLE IF NOT EXISTS payment_transaction_registry (
        transaction_id VARCHAR(64) PRIMARY KEY,
        request_type VARCHAR(32) NOT NULL CHECK (
          request_type IN ('wallet_deposit', 'verification_payment')
        ),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    table: "schema_migrations",
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
];

async function getExistingTablesInSchema(
  client: PoolClient,
  schema: string
): Promise<Set<string>> {
  const result = await client.query<{ tablename: string }>(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = $1`,
    [schema]
  );
  return new Set(result.rows.map((row) => row.tablename));
}

export async function initializeDatabaseSchema(options?: {
  schema?: string;
}): Promise<DatabaseInitResult> {
  const schema = options?.schema ?? "public";
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name: ${schema}`);
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    if (schema !== "public") {
      await client.query(`SET LOCAL search_path TO "${schema}", public`);
    }

    const beforeTables = await getExistingTablesInSchema(client, schema);
    const clockRes = await client.query<{ db_now: Date }>("SELECT NOW() AS db_now");
    syncDbClockOffsetFromDbNow(clockRes.rows[0]?.db_now);
    const existingTables: RequiredTableName[] = [];
    const createdTables: RequiredTableName[] = [];

    for (const step of SCHEMA_STATEMENTS) {
      await client.query(step.sql);
      if (step.table) {
        if (beforeTables.has(step.table)) {
          existingTables.push(step.table);
        } else {
          createdTables.push(step.table);
        }
      }
    }

    const afterTables = await getExistingTablesInSchema(client, schema);
    const missingAfter = REQUIRED_TABLES.filter((t) => !afterTables.has(t));
    if (missingAfter.length > 0) {
      throw new Error(
        `Database initialization failed: missing tables after setup: ${missingAfter.join(", ")}`
      );
    }

    await client.query("COMMIT");

    console.info("[DB Init] Schema verification complete", {
      schema,
      existingTables,
      createdTables,
    });

    return {
      schema,
      existingTables,
      createdTables,
      verifiedTables: [...REQUIRED_TABLES],
    };
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("[DB Init] Failed to initialize database schema:", error);
    throw error;
  } finally {
    client.release();
  }
}

export const REQUIRED_CRITICAL_COLUMNS: ReadonlyArray<{
  table: RequiredTableName;
  column: string;
}> = [
  { table: "users", column: "post_edit_date" },
  { table: "users", column: "post_edit_count" },
  { table: "users", column: "name_updated_at" },
  { table: "users", column: "username_updated_at" },
  { table: "users", column: "verified_until" },
  { table: "users", column: "privacy_settings" },
  { table: "users", column: "role" },
  { table: "users", column: "post_save_date" },
  { table: "users", column: "post_save_count" },
  { table: "users", column: "post_repost_date" },
  { table: "users", column: "post_repost_count" },
  { table: "users", column: "post_quote_repost_date" },
  { table: "users", column: "post_quote_repost_count" },
  { table: "user_statuses", column: "audio_public_id" },
  { table: "user_statuses", column: "video_public_id" },
  { table: "user_statuses", column: "comment_count" },
  { table: "user_statuses", column: "expires_at" },
  { table: "user_statuses", column: "deleted_at" },
  { table: "user_devices", column: "is_revoked" },
  { table: "payment_transaction_registry", column: "transaction_id" },
  { table: "payment_transaction_registry", column: "request_type" },
];

export const REQUIRED_CRITICAL_INDEXES: readonly string[] = [
  "idx_user_statuses_active_feed",
  "idx_rate_limit_counters_reset_time",
  "idx_users_verified_until",
  "idx_verification_payment_requests_user_created",
];

export async function verifyDatabaseSchema(options?: {
  schema?: string;
  checkMigrations?: boolean;
}): Promise<{ schema: string; verifiedTables: RequiredTableName[] }> {
  const schema = options?.schema ?? "public";
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name: ${schema}`);
  }

  const res = await pool.query<{ tablename: string }>(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = $1`,
    [schema]
  );
  const existing = new Set(res.rows.map((row) => row.tablename));
  const missingTables = REQUIRED_TABLES.filter((table) => !existing.has(table));

  if (missingTables.length > 0) {
    throw new Error(
      `Database schema verification failed: missing tables (${missingTables.join(", ")}). Run "npm run db:migrate" or "npm run db:init" before starting the server.`
    );
  }

  const colRes = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = $1`,
    [schema]
  );
  const existingCols = new Set(
    colRes.rows.map((r) => `${r.table_name}.${r.column_name}`)
  );
  const missingCols = REQUIRED_CRITICAL_COLUMNS.filter(
    (c) => !existingCols.has(`${c.table}.${c.column}`)
  ).map((c) => `${c.table}.${c.column}`);

  if (missingCols.length > 0) {
    throw new Error(
      `Database schema verification failed: missing critical columns (${missingCols.join(", ")}). Run "npm run db:migrate" before starting the server.`
    );
  }

  const idxRes = await pool.query<{ indexname: string }>(
    `SELECT indexname
     FROM pg_indexes
     WHERE schemaname = $1`,
    [schema]
  );
  const existingIndexes = new Set(idxRes.rows.map((r) => r.indexname));
  const missingIndexes = REQUIRED_CRITICAL_INDEXES.filter(
    (idx) => !existingIndexes.has(idx)
  );

  if (missingIndexes.length > 0) {
    throw new Error(
      `Database schema verification failed: missing critical indexes (${missingIndexes.join(", ")}). Run "npm run db:migrate" before starting the server.`
    );
  }

  if (options?.checkMigrations !== false) {
    const migrationsDir = path.join(process.cwd(), "database", "migrations");
    if (fs.existsSync(migrationsDir)) {
      const expectedMigrations = getOrderedMigrationFiles(migrationsDir);
      const migRes = await pool.query<{ version: string }>(
        `SELECT version FROM ${schema === "public" ? "schema_migrations" : `"${schema}".schema_migrations`}`
      );
      const appliedMigrations = new Set(migRes.rows.map((r) => r.version));
      const pendingMigrations = expectedMigrations.filter(
        (m) => !appliedMigrations.has(m)
      );

      if (pendingMigrations.length > 0) {
        throw new Error(
          `Database schema verification failed: unapplied migrations (${pendingMigrations.join(", ")}). Run "npm run db:migrate" before starting the server.`
        );
      }
    }
  }

  return {
    schema,
    verifiedTables: [...REQUIRED_TABLES],
  };
}

let initPromise: Promise<DatabaseInitResult> | null = null;

export function ensureDatabaseInitialized(): Promise<DatabaseInitResult> {
  if (!initPromise) {
    initPromise = initializeDatabaseSchema().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

if (require.main === module) {
  initializeDatabaseSchema()
    .then(async (result) => {
      console.log("Database initialization completed:", result);
      await closeDatabasePool();
      process.exit(0);
    })
    .catch(async (error) => {
      console.error("Database initialization failed:", error);
      await closeDatabasePool();
      process.exit(1);
    });
}
