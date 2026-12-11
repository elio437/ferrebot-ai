# FerreBot AI

API conversacional para una ferretería, desarrollada para la evaluación técnica de Novaly. Responde preguntas sobre productos, servicios y horarios, consulta precios y existencias en MySQL y registra pedidos de varios productos con confirmación explícita. El mismo núcleo atiende una API REST autenticada y un webhook de Meta Messenger.

## Funcionalidades

- Consulta de FAQ mediante embeddings y búsqueda vectorial en Qdrant. Las respuestas sobre precios y disponibilidad se fundamentan en el catálogo de MySQL.
- Conversación contextual, historial por usuario y canal, cotizaciones y carrito persistente.
- Pedidos con datos de entrega, resumen vigente, acuse y confirmación posterior. MySQL revalida precio y stock y registra cabecera, líneas y descuento en una transacción.
- Integración de OpenAI mediante Responses API y Function Calling. El backend fija la identidad, valida los argumentos y decide si se autoriza una operación.
- Canal Messenger con verificación HMAC, cola persistente y acuse por fragmento. El modo mock permite evaluar la API con las mismas bases locales sin consumo de OpenAI.

## Arquitectura y tecnologías

Node.js y JavaScript ESM, Express, MySQL 8.4 con mysql2, Qdrant y el SDK de OpenAI. Zod valida entradas, Pino registra eventos con redacción, Helmet configura cabeceras y Vitest con Supertest cubre las pruebas. Docker Compose ejecuta la API y las bases. GitHub Actions instala dependencias, ejecuta lint y la suite general y comprueba las sondas en contenedores.

```mermaid
flowchart LR
    REST[Cliente REST] --> API[Express · 3000]
    META[Meta Messenger] --> WEB[Webhook · 3001]
    WEB --> QUEUE[Cola de Messenger]
    API --> CHAT[Núcleo conversacional]
    QUEUE --> CHAT
    CHAT --> PROVIDER[Responses API o mock]
    CHAT --> TOOLS[Herramientas validadas]
    TOOLS --> SQL[(MySQL · catálogo y pedidos)]
    TOOLS --> FAQ[(Qdrant · FAQ)]
    CHAT --> SQL
    QUEUE --> SQL
    QUEUE --> SEND[Meta Send API]
```

La arquitectura, el modelo relacional y la secuencia conversacional se describen en [arquitectura](docs/ARCHITECTURE.md), [persistencia](docs/PERSISTENCE.md) y [agente](docs/AGENT.md).

| Directorio | Contenido |
| --- | --- |
| `src/domain/`, `src/application/` | Contratos, reglas de negocio y casos de uso |
| `src/infrastructure/`, `src/interfaces/http/` | Adaptadores MySQL, Qdrant, OpenAI y Meta, REST, webhook y contrato OpenAPI |
| `src/config/`, `src/prompts/` | Validación de variables y versiones del prompt |
| `migrations/`, `seeds/`, `scripts/` | Esquema SQL, catálogo inicial y comandos de operación |
| `tests/`, `.github/workflows/` | Pruebas automatizadas y CI |
| `docs/` | Guías técnicas y evidencia resumida |

## Requisitos

- Git, Node.js 24.21.0 y npm 11.19.0.
- Docker con Compose v2. Imágenes de referencia: MySQL 8.4.9 y Qdrant v1.17.1.
- PowerShell 7 para ejecutar los ejemplos. OpenAI y Meta requieren credenciales propias únicamente si se activan.

## Instalación y arranque en modo mock

En una copia nueva del repositorio, genera contraseñas locales y un bearer de demostración. El bloque se rehúsa a sobrescribir una configuración existente. Guarda los valores únicamente en `.env`.

```powershell
git clone https://github.com/elio437/ferrebot-ai.git
Set-Location ferrebot-ai
npm.cmd ci

if (Test-Path -LiteralPath '.env') { throw 'Usa una copia nueva o conserva el .env existente.' }
$template = Get-Content -Raw -LiteralPath '.env.example'
$appPassword = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
$rootPassword = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
$restToken = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
$template = $template -replace '(?m)^MYSQL_PASSWORD=\r?$', "MYSQL_PASSWORD=$appPassword"
$template = $template -replace '(?m)^MYSQL_ROOT_PASSWORD=\r?$', "MYSQL_ROOT_PASSWORD=$rootPassword"
$template = $template -replace '(?m)^CHAT_REST_TOKENS=.*$', ('CHAT_REST_TOKENS=''{0}''' -f (ConvertTo-Json @{ evaluador = $restToken } -Compress))
Set-Content -LiteralPath '.env' -Value $template -Encoding utf8NoBOM -NoNewline

docker compose config --quiet
docker compose up -d --build --wait --wait-timeout 150
docker compose cp mysql:/var/lib/mysql/public_key.pem ./mysql-local-public.pem
$env:MYSQL_SERVER_PUBLIC_KEY_FILE = './mysql-local-public.pem'
npm.cmd run db:migrate
npm.cmd run db:seed
npm.cmd run rag:index
npm.cmd run rag:validate
Invoke-RestMethod 'http://127.0.0.1:3000/health'
Invoke-RestMethod 'http://127.0.0.1:3000/ready'
```

La migración registra versiones y hashes. La semilla inserta SKU faltantes y conserva el stock existente. La indexación asigna IDs estables a las 11 FAQ. `/health` indica que Express responde y `/ready` comprueba la conectividad con MySQL y Qdrant. Usa `docker compose stop` para pausar los servicios y conservar los volúmenes. Conserva también las credenciales de MySQL asociadas al volumen.

### Variables de entorno

| Variables | Uso |
| --- | --- |
| `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_ROOT_PASSWORD` | Datos de la instancia y credenciales locales. Solo el contenedor de MySQL recibe la contraseña root |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_SERVER_PUBLIC_KEY_FILE` | Conexión desde el host y clave RSA pública para el cliente de MySQL en el host |
| `PORT`, `QDRANT_PORT`, `QDRANT_URL`, `QDRANT_API_KEY` | Puertos locales y conexión vectorial. Si cambias el puerto publicado de Qdrant, ajusta también su URL en los comandos del host |
| `CHAT_PROVIDER`, `EMBEDDING_PROVIDER`, `OPENAI_API_KEY`, `OPENAI_CHAT_MODEL`, `OPENAI_EMBEDDING_MODEL` | Ambos proveedores son `mock` en la plantilla. En modo real usan `openai` con una clave del evaluador |
| `RAG_SCORE_THRESHOLD`, `RAG_TOP_K`, `RAG_COLLECTION_PREFIX` | Umbral 0.35 en mock y 0.56 en el perfil real validado, número de resultados y prefijo de colección |
| `CHAT_REST_TOKENS`, `CORS_ALLOWED_ORIGINS`, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX` | Identidades bearer, orígenes web permitidos y límites por IP |
| `MESSENGER_ENABLED`, `META_WEBHOOK_PORT`, `META_PAGE_ID`, `META_APP_SECRET`, `META_PAGE_ACCESS_TOKEN`, `META_VERIFY_TOKEN` | Activación, puerto e identidad del canal Messenger |

Consulta [la plantilla completa](.env.example) para ajustar timeouts, dimensiones y demás parámetros. El modo mock requiere `NODE_ENV=development` o `test`.

## API REST

Conserva la variable `$restToken` generada en el arranque. Si abres otra sesión, recupera el token del principal de tu `.env` en privado.

```powershell
$api = 'http://127.0.0.1:3000'
$headers = @{ Authorization = "Bearer $restToken" }
function Send-FerreBotMessage([string]$text) {
    $body = @{ messageId = [guid]::NewGuid().ToString(); message = $text } | ConvertTo-Json -Compress
    Invoke-RestMethod "$api/api/v1/chat/messages" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
}

Send-FerreBotMessage 'Hola'
Send-FerreBotMessage '¿Cuál es el horario de atención?'
Send-FerreBotMessage '¿Cuál es el precio del cemento Portland?'
```

El saludo inicial es «Hola, ¿en qué puedo ayudarte hoy?». Los mensajes de ejemplo ejercitan FAQ y catálogo sin generar pedidos. Para evaluar una compra, usa una base aislada. Si un turno devuelve `requiresDeliveryAck: true`, envía el mismo `messageId` a `POST /api/v1/chat/deliveries` y confirma el resumen en un turno posterior con un ID nuevo. La identidad es la del token. Repetir el mismo ID y contenido devuelve el resultado persistido. El [contrato OpenAPI](src/interfaces/http/openapi.json) también se sirve en `GET /openapi.json`.

## OpenAI real

En tu `.env` configura `CHAT_PROVIDER=openai`, `EMBEDDING_PROVIDER=openai`, `OPENAI_API_KEY` y `RAG_SCORE_THRESHOLD=0.56`. El perfil validado usa GPT-6 Luna y `text-embedding-3-small` con 1536 dimensiones. Abre una sesión con las variables actualizadas, ejecuta `npm.cmd run rag:index` y verifica la colección con `npm.cmd run rag:validate`. Aplica la configuración a la API con `docker compose up -d --no-deps --wait api`. Los perfiles mock y real usan colecciones distintas. Indexar por primera vez y consultar el proveedor real puede generar consumo. [Guía de RAG](docs/RAG.md) · [Evidencia de OpenAI](docs/OPENAI-VALIDATION.md)

## Messenger y Ngrok

Configura tu propia app y página en Meta, completa las variables `META_*` y habilita `MESSENGER_ENABLED=true`. Aplica la configuración recreando solo la API. Para probar con Ngrok, abre un túnel HTTPS hacia `127.0.0.1:3001` y configura el callback `/webhook` para `messages` y `message_deliveries`. Mantén el puerto REST 3000 y los de MySQL y Qdrant fuera del túnel.

La integración se acreditó en modo desarrollo de Meta, con cuentas autorizadas. Un acuse con solo `watermark` deja pendiente el pedido hasta que exista un acuse que acredite todos los fragmentos del resumen. [Configuración y pruebas del canal](docs/MESSENGER.md)

## Pruebas y resultados

```powershell
npm.cmd run lint
npm.cmd test
npm.cmd run test:qdrant
# Prepara primero el entorno definido en docs/PERSISTENCE.md.
npm.cmd run test:mysql
docker compose config --quiet
```

El cierre técnico aprobó **175 de 175 pruebas**: 93 generales, 76 de MySQL y 6 de Qdrant. ESLint y Compose pasaron. Las pruebas de integración usan bases aisladas y proveedores simulados. La evidencia de OpenAI y Messenger reales procede de verificaciones anteriores. [Resultados y trazabilidad](docs/VALIDATION.md) · [Preparación de MySQL de pruebas](docs/PERSISTENCE.md#pruebas-con-un-mysql-separado)

## Seguridad y alcance de la entrega

Compose publica los servicios en loopback. REST valida bearer, aplica límites por IP y restringe orígenes de navegador según configuración. El webhook valida HMAC sobre el cuerpo original. Guarda secretos en `.env` y usa datos sintéticos en las pruebas y demostraciones. El filtro de texto reduce la exposición de datos de entrega, con cobertura limitada para direcciones poco estructuradas. Una operación pública requiere definir gestión de secretos, retención, protección de la entrada y acceso a los servicios.

El proyecto tiene un recorrido local reproducible y una integración Messenger probada mediante un túnel temporal. El informe Word o PDF del flujo técnico se entrega por separado. El trabajo se planificó con [PRP Manager de willywg](https://github.com/willywg/prp-manager) y contó con asistencia de Codex. [Estado de entrega](PRPs/007--delivery.md)
