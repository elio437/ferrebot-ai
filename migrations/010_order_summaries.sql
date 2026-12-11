CREATE TABLE IF NOT EXISTS order_summaries (
  message_id INT UNSIGNED PRIMARY KEY,
  conversation_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  cart_version INT UNSIGNED NOT NULL,
  quote JSON NOT NULL,
  order_id INT UNSIGNED NULL,
  CONSTRAINT uq_order_summaries_order UNIQUE (order_id),
  INDEX ix_order_summaries_owner (conversation_id, user_id),
  CONSTRAINT fk_order_summaries_message FOREIGN KEY (conversation_id, message_id) REFERENCES messages(conversation_id, id),
  CONSTRAINT fk_order_summaries_owner FOREIGN KEY (conversation_id, user_id) REFERENCES conversations(id, user_id),
  CONSTRAINT fk_order_summaries_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT ck_order_summaries_quote CHECK (JSON_TYPE(quote) = 'ARRAY')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
