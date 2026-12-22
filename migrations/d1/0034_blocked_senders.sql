-- Senders the owner marked as spam. Deployment-wide: a block applies to every
-- mailbox. `pattern` is a lowercased address (`user@host`) or a whole domain
-- (`@host`). Mail from a match is stored as usual, filed under Spam.
CREATE TABLE blocked_senders (
  pattern TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
