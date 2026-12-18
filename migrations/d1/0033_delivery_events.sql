CREATE TABLE delivery_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  mailbox_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('delivered', 'deferred', 'bounced', 'rejected', 'complained', 'failed', 'unknown')),
  recipient TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_delivery_events_mailbox_provider ON delivery_events(mailbox_id, provider_message_id, id);
