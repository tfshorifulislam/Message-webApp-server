-- Ad campaign wallet charges (migration 025)
--
-- Ad campaign creation now charges the advertiser's wallet: the
-- campaign `budget` (BDT units, minimum ৳100) is deducted atomically in
-- the same transaction that inserts the campaign, the wallet row is
-- locked SELECT ... FOR UPDATE, and a wallet_transactions debit row is
-- written with reference_id = the ad campaign id. The debit starts
-- `pending` (reserved), becomes `completed` when an admin approves the
-- campaign, and is refunded (status `rejected` + a compensating
-- `refund` credit) when a pending campaign is rejected or cancelled.
-- This migration adds the 'ad_campaign' category to the ledger CHECK
-- constraint; balances remain integer poisha and can never go negative
-- (wallets.balance_poisha CHECK >= 0 plus the locked balance check).

ALTER TABLE wallet_transactions
  DROP CONSTRAINT IF EXISTS wallet_transactions_category_check;

ALTER TABLE wallet_transactions
  ADD CONSTRAINT wallet_transactions_category_check CHECK (
    category IN ('withdrawal', 'refund', 'admin_credit', 'ad_campaign')
  );
