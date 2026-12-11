CREATE TABLE IF NOT EXISTS messages (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  conversation_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  role ENUM('user', 'assistant', 'tool', 'system') NOT NULL,
  content MEDIUMTEXT NOT NULL,
  external_message_id VARCHAR(191) COLLATE utf8mb4_0900_bin NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT uq_messages_external UNIQUE (user_id, external_message_id),
  CONSTRAINT uq_messages_conversation_id UNIQUE (conversation_id, id),
  INDEX ix_messages_owner (conversation_id, user_id),
  CONSTRAINT fk_messages_owner FOREIGN KEY (conversation_id, user_id) REFERENCES conversations(id, user_id),
  CONSTRAINT ck_messages_content CHECK (CHAR_LENGTH(TRIM(content)) > 0),
  CONSTRAINT ck_messages_external CHECK (external_message_id IS NULL OR CHAR_LENGTH(TRIM(external_message_id)) > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
