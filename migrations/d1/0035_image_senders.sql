-- Senders whose remote images the owner chose to always show, in every browser.
-- `pattern` is a lowercased address (`user@host`) or a whole domain (`@host`).
CREATE TABLE trusted_image_senders (
  pattern TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
