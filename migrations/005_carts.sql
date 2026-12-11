CREATE TABLE IF NOT EXISTS carts (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  conversation_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  version INT UNSIGNED NOT NULL DEFAULT 0,
  summary_version INT UNSIGNED NULL,
  summary_message_id INT UNSIGNED NULL,
  customer_name VARCHAR(191) NULL,
  customer_phone VARCHAR(32) NULL,
  delivery_address VARCHAR(512) NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT uq_carts_conversation UNIQUE (conversation_id),
  INDEX ix_carts_owner (conversation_id, user_id),
  INDEX ix_carts_summary (conversation_id, summary_message_id),
  CONSTRAINT fk_carts_owner FOREIGN KEY (conversation_id, user_id) REFERENCES conversations(id, user_id),
  CONSTRAINT fk_carts_summary FOREIGN KEY (conversation_id, summary_message_id) REFERENCES messages(conversation_id, id),
  CONSTRAINT ck_carts_summary CHECK (
    (summary_version IS NULL AND summary_message_id IS NULL)
    OR (summary_version IS NOT NULL AND summary_message_id IS NOT NULL AND summary_version = version)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
