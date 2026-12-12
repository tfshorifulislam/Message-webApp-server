-- Dashboard, sponsored ads and monetization (migration 023)
--
-- Reuses existing tables: users (owner/viewer), user_statuses (posts),
-- mutual_friendships (new mutuals), feed_impressions (organic views),
-- user_relationships (blocked pairs) and feed_hidden_posts.
-- No payment provider exists yet, so campaigns are created in a
-- pending-review state and only become deliverable after admin approval.

-- App-level role for admin authorization (campaign/monetization review).
-- There was previously no app-admin concept (only conversation roles).
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'member'
    CHECK (role IN ('admin', 'member'));

-- Profile verification flag (reviewed manually by admins; no automated
-- verification flow exists yet).
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE;

-- Sponsored post campaigns. `budget` is the maximum number of sponsored
-- impressions the campaign may be served (its impression limit).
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

-- One live (pending/active/paused) campaign per post at a time.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_campaigns_post_live_unique
  ON ad_campaigns (post_id)
  WHERE status IN ('pending', 'active', 'paused');

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_advertiser_created
  ON ad_campaigns (advertiser_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_delivery
  ON ad_campaigns (status, start_at, end_at);

-- Sponsored impressions are tracked separately from organic
-- feed_impressions and never count as organic recommendations.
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

-- Sponsored clicks, at most one counted click per user per campaign per
-- day (enforced with a unique expression index plus a service check).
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

-- Monetization applications. Eligibility is verified by the server at
-- submission time and snapshotted into criteria_snapshot for review.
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

-- Prevent duplicate pending applications (and duplicate approvals).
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
