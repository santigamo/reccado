-- 0036_members.sql
-- People who can sign in without owning the deployment.
--
-- Deliberately not a role column on owner_identities: every check that reads that
-- table takes a row in it to mean "may do anything", and so does any older version
-- of the Worker. A member is somebody those checks have never heard of, so
-- forgetting one denies instead of allowing.
CREATE TABLE members (
  -- Lowercased, like owner_identities.identity.
  email TEXT PRIMARY KEY,
  name TEXT,
  added_at TEXT NOT NULL,
  added_by TEXT NOT NULL
);

-- What a member may open. 'mailbox' holds a mailboxes.mailbox_id; 'domain' holds a
-- domain name and covers every mailbox whose primary address is on it, including
-- ones created later. No row, no access.
CREATE TABLE member_access (
  email TEXT NOT NULL REFERENCES members(email) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mailbox', 'domain')),
  value TEXT NOT NULL,
  PRIMARY KEY (email, kind, value)
);
