CREATE TABLE IF NOT EXISTS messenger_parts (
  event_id BIGINT UNSIGNED NOT NULL,
  part_number SMALLINT UNSIGNED NOT NULL,
  reply_text TEXT NULL,
  status ENUM('pending','dispatching','accepted') NOT NULL DEFAULT 'pending',
  meta_mid VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NULL,
  delivered_ms BIGINT UNSIGNED NULL,
  PRIMARY KEY (event_id, part_number),
  KEY ix_messenger_part_mid (meta_mid),
  CONSTRAINT fk_messenger_part_event FOREIGN KEY (event_id) REFERENCES messenger_events (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
