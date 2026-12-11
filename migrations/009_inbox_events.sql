CREATE TABLE IF NOT EXISTS inbox_events (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  external_event_id VARCHAR(191) COLLATE utf8mb4_0900_bin NOT NULL,
  payload_hash BINARY(32) NOT NULL,
  status ENUM('pending', 'processed', 'failed') NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  result JSON NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT uq_inbox_events_external UNIQUE (user_id, external_event_id),
  INDEX ix_inbox_events_status (status, id),
  CONSTRAINT fk_inbox_events_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT ck_inbox_events_external CHECK (CHAR_LENGTH(TRIM(external_event_id)) > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
