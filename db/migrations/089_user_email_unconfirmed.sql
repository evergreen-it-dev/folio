-- True: nobody the instance trusts confirmed that the email belongs to the person using the account. Such an account
-- is never linked to a sign-in by email. Accounts from before this migration are not marked: nothing tells them apart.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_unconfirmed boolean NOT NULL DEFAULT false;
