CREATE TABLE mcp_tasks (
  task_id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('working', 'input_required', 'completed', 'failed', 'cancelled')),
  status_message TEXT,
  created_at TEXT NOT NULL,
  last_updated_at TEXT NOT NULL,
  ttl_ms INTEGER,
  poll_interval_ms INTEGER,
  context_json TEXT NOT NULL,
  input_requests_json TEXT,
  input_responses_json TEXT,
  used_input_keys_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT,
  error_json TEXT,
  client_capabilities_json TEXT
);

CREATE INDEX idx_mcp_tasks_created ON mcp_tasks(created_at);
