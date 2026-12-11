# Arquitectura de FerreBot AI

Express, MySQL, la recuperación de FAQ, el motor de pedidos y el núcleo de chat compartido por REST y Messenger están implementados. Consulta [FOUNDATION.md](FOUNDATION.md), [PERSISTENCE.md](PERSISTENCE.md), [RAG.md](RAG.md), [ORDERS.md](ORDERS.md), [AGENT.md](AGENT.md) y [MESSENGER.md](MESSENGER.md).

```mermaid
flowchart TD
  M[Messenger] --> W[Webhook Meta]
  C[Cliente REST] --> R[API REST]
  W --> MQ[Cola de Messenger en MySQL]
  MQ --> MP[Procesador Messenger]
  MP --> A[Servicio conversacional]
  R --> A
  A <--> O[OpenAI Responses API]
  A --> T[Registro de herramientas validadas]
  T --> I[Inventario y carrito]
  T --> P[Pedidos]
  T --> K[Recuperación FAQ]
  I --> DB[(MySQL)]
  P --> DB
  A --> DB
  K --> E[OpenAI Embeddings]
  K --> Q[(Qdrant)]
  A --> MP
  MP --> S[Meta Send API]
```

Estructura sugerida: src/config, src/domain, src/application, src/infrastructure/{mysql,qdrant,openai,meta}, src/interfaces/http, src/prompts, src/app.js, src/server.js; migrations/, seeds/, tests/, docs/, PRPs/. Separar controladores, casos de uso, repositorios y adaptadores.

MySQL: users (channel, external_id unique); conversations; messages (role, content, external_message_id o clave idempotente); products (SKU, name, description, unit, price DECIMAL, stock); carts/cart_items; orders/order_items (precio capturado, cantidad y total, identidad/dirección de entrega como snapshot); inbox_events (estado, payload mínimo, intentos, clave única); opcional outbox para Meta. FK, índices y constraints. Versionar carrito; ligar confirmación al resumen vigente y al mensaje entrante. No confiar en el LLM para verificar confirmación ni identidad; si ambiguo solicitar aclaración. No reservar stock hasta confirmación; revalidar entonces. No inventar costo de envío. Separar estado provisional de pedido confirmado.

El esquema implementado guarda un hash SHA-256 del evento y su resultado opcional. Los repositorios reciben los identificadores internos del usuario y la conversación. El motor de pedidos registra una instantánea del resumen después de su entrega y confirma a partir de un mensaje persistido del cliente. Consolida pedido, detalle y descuento en una sola transacción con bloqueo ordenado de productos.

Qdrant: colección FAQ con embeddings de preguntas/respuestas originales y metadatos id, categoría, fuente; semilla idempotente; dimensiones acordes al modelo y distancia coseno, umbral configurable calibrado con pruebas. MySQL es autoridad de disponibilidad; si FAQ menciona destornilladores, no significa que exista stock. OpenAI no recibe información irrelevante ni PII innecesaria.

Embeddings y generación tienen adaptadores separados del SDK oficial de OpenAI. Los mocks requieren selección explícita y se limitan a desarrollo y pruebas. Cada perfil de embeddings usa una colección independiente. La evidencia de OpenAI real se registra en [OPENAI-VALIDATION.md](OPENAI-VALIDATION.md).

API REST implementada con `GET /health`, `GET /ready`, `GET /openapi.json`, `POST /api/v1/chat/messages` y `POST /api/v1/chat/deliveries`. Los POST derivan la identidad de la credencial bearer. El listener de Messenger expone solo `GET /webhook` y `POST /webhook` en otro puerto. Usa HMAC y valida la página antes de persistir cada evento en `messenger_events`. El procesador reutiliza el núcleo de chat con identidad página-PSID en el canal Messenger y registra cada envío en `messenger_parts`. La aceptación de Send API y el acuse firmado de entrega se registran por separado.

En la fundación, `server.js` carga el entorno y conecta las comprobaciones de infraestructura a `app.js`. `GET /health` verifica Express sin consultar servicios. `GET /ready` ejecuta en paralelo un `SELECT 1` autenticado en la base configurada y una solicitud HTTP a `/readyz` de Qdrant. Responde 503 si alguna falla. El estado de las migraciones, los índices FAQ y los proveedores externos se validará en los PRPs que los implementen. Los logs HTTP registran identificador de solicitud, método, estado y duración.

Seguridad: .env ignorado, configuración validada, SQL parametrizado, rate limits, timeouts, HTTPS, verificación HMAC del cuerpo original de Meta, comparar firma en tiempo constante, no registrar credenciales/PII. Aislamiento por canal y usuario; no usar datos reales para pruebas. No afirmar cumplimiento legal ni producción sin validar.

Referencias: https://developers.openai.com/api/docs/guides/function-calling ; https://developers.openai.com/api/docs/guides/embeddings ; https://qdrant.tech/documentation/quickstart/ ; https://developers.facebook.com/docs/messenger-platform/getting-started/quick-start ; https://github.com/willywg/prp-manager
