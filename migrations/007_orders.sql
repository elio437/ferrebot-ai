CREATE TABLE IF NOT EXISTS orders (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  conversation_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  confirmation_message_id INT UNSIGNED NOT NULL,
  cart_version INT UNSIGNED NOT NULL,
  customer_name VARCHAR(191) NOT NULL,
  customer_phone VARCHAR(32) NOT NULL,
  delivery_address VARCHAR(512) NOT NULL,
  total DECIMAL(22,2) NOT NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT uq_orders_confirmation UNIQUE (user_id, confirmation_message_id),
  INDEX ix_orders_owner (conversation_id, user_id, id),
  INDEX ix_orders_message (conversation_id, confirmation_message_id),
  CONSTRAINT fk_orders_owner FOREIGN KEY (conversation_id, user_id) REFERENCES conversations(id, user_id),
  CONSTRAINT fk_orders_message FOREIGN KEY (conversation_id, confirmation_message_id) REFERENCES messages(conversation_id, id),
  CONSTRAINT ck_orders_total CHECK (total >= 0),
  CONSTRAINT ck_orders_delivery CHECK (
    CHAR_LENGTH(TRIM(customer_name)) > 0
    AND CHAR_LENGTH(TRIM(customer_phone)) > 0
    AND CHAR_LENGTH(TRIM(delivery_address)) > 0
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
