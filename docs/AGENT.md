# Núcleo conversacional

FerreBot implementa el [servicio conversacional](../src/application/chat.js) como un caso de uso independiente del canal. REST autentica a cada principal antes de invocarlo. El servicio lee historial y carrito, ejecuta herramientas locales y persiste el turno. Responses API se usa mediante el SDK oficial. El modelo configurable por defecto es `gpt-6-luna`, una opción económica con soporte oficial para Function Calling y el reemplazo recomendado de GPT-5.4 nano. [Ficha de GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [Deprecaciones de OpenAI](https://developers.openai.com/api/docs/deprecations)

## Prompt y verificación

El [prompt ferrebot-v1.5](../src/prompts/ferrebot-v1.5.js) distingue exploración, asesoramiento, consultas, cotizaciones e interés de compra. Conserva el saludo literal, que el backend resuelve localmente para saludos aislados o antepone a la primera respuesta cuando ya hay una consulta. Se conservan [v1.4](../src/prompts/ferrebot-v1.4.js), [v1.3](../src/prompts/ferrebot-v1.3.js) y [v1.2](../src/prompts/ferrebot-v1.2.js).

El modelo selecciona las herramientas y propone sus argumentos. La ronda final de Responses devuelve una disposición JSON y un nivel de detalle. El backend combina hechos de catálogo, cotizaciones y FAQ con redacción validada. El detalle puede incorporar la descripción real del producto. La disposición no puede autorizar compras ni aportar cifras o condiciones. Los resúmenes y los resultados transaccionales conservan sus textos autorizados. El agente usa un referente inequívoco mientras siga vigente.

## Contratos de herramientas

El registro explícito declara herramientas `strict: true`, propiedades requeridas y `additionalProperties: false`. Zod valida de nuevo cada argumento. Los errores de negocio llegan como `{ ok: false, code, message }`. Una caída de MySQL, Qdrant, el adaptador de embeddings o Responses aborta el turno con un código público estable.

- `search_knowledge({ query, category })` busca en Qdrant con el umbral configurado. Usa `category: null` si no hay filtro.
- `search_products({ query })` y `check_stock({ productId, quantity })` consultan MySQL.
- `list_products({ query, availableOnly, limit, afterId })` explora el catálogo MySQL. `query=null` recorre el catálogo. La búsqueda textual usa nombres y descripciones, y `availableOnly` limita a productos con stock. `limit` admite hasta 10 y `afterId=null` inicia la consulta. `check_stock` devuelve el importe de una cantidad hipotética sin cambiar el carrito.
- `quote_products({ items })` recibe todas las líneas de una cotización. Cada línea lleva `query` o `productId` de una referencia vigente, `quantity` y la `mention` literal que la sustenta. Se valida la cobertura de las líneas reconocidas, se consultan precios y stock y se calcula el total con `buildQuote`. Las líneas ambiguas, ausentes o sin suficiente stock no devuelven total ni subtotales parciales. La herramienta no usa el carrito.
- `get_cart({})`, `update_cart({ items, removeProductIds })` y `cancel_cart({})` operan sobre el carrito del usuario autenticado. Las listas de un cambio pueden estar vacías.
- `save_customer_data({})` acepta únicamente campos extraídos del mensaje autenticado. Usa `Nombre:`, `Celular:` y `Dirección:` para el flujo reproducible.
- `get_order_summary({})` devuelve un resumen pendiente de entrega. `confirm_order({})` exige la confirmación inequívoca del mensaje autenticado actual. El backend aporta los IDs de conversación, resumen y mensaje, y revalida el pedido mediante el [motor de pedidos](ORDERS.md).

```mermaid
sequenceDiagram
    participant C as Cliente REST
    participant A as Servicio de chat
    participant DB as MySQL
    participant IA as Responses API o mock
    participant T as Herramientas
    C->>A: POST messages con bearer y messageId
    A->>DB: Bloquear principal, deduplicar y leer contexto
    A->>IA: Prompt, historial minimizado y herramientas
    IA-->>A: function_call con call_id
    A->>T: Validar y ejecutar en secuencia
    T-->>A: Resultado estructurado
    A->>IA: Elementos previos y function_call_output
    IA-->>A: Respuesta final
    A->>DB: Confirmar turno, efectos y resultado
    A-->>C: Respuesta con modo y requestId
    opt Resumen recibido
        C->>A: POST deliveries con el messageId del resumen
        A->>DB: Registrar entrega e instantánea vigente
    end
```

El adaptador usa `tool_choice: auto` durante la selección, `parallel_tool_calls: false`, `store: false` y pasa los elementos previos de respuesta, incluido el razonamiento cifrado cuando exista. Devuelve cada `function_call_output` con el `call_id` correspondiente. El backend deshabilita nuevas herramientas después de preparar un resumen o consolidar una confirmación. [Guía de Function Calling](https://developers.openai.com/api/docs/guides/function-calling) · [Reutilización de razonamiento sin estado](https://developers.openai.com/api/docs/guides/reasoning)

## Persistencia, entrega e identidad

- La identidad y el canal proceden del adaptador. REST autentica con un bearer hexadecimal de 64 caracteres asociado a un principal y rechaza campos adicionales como `userId`. El espacio de nombres REST queda separado de Messenger.
- MySQL bloquea la identidad y conversación, registra el evento `chat:<messageId>` y su hash de contenido, y guarda mensajes, cambios comerciales y resultado en una sola transacción. El pedido usa un savepoint sobre la misma conexión. Un error después de una mutación revierte el turno. Una repetición del mismo principal y contenido devuelve el resultado anterior. El mismo ID con otro contenido devuelve 409.
- El historial reciente se reconstruye desde MySQL. El valor inicial es 8 mensajes y 640 caracteres por mensaje previo. Se enmascaran datos de entrega reconocidos antes de enviar el texto al proveedor. Los campos etiquetados se procesan localmente. El enmascarado de texto libre es heurístico. Los logs técnicos contienen estado, duración e identificador de solicitud.
- En REST, una respuesta que contiene un resumen indica `requiresDeliveryAck: true`. El cliente acusa recibo solo después de recibir el cuerpo con `POST /api/v1/chat/deliveries` y el mismo `messageId`. Esto acredita recepción declarada por el cliente autenticado. El backend registra el mensaje de resumen al procesar ese acuse. La siguiente confirmación requiere un mensaje nuevo y posterior. Si el carrito cambió durante la entrega, el acuse falla y el cliente debe solicitar otro resumen.
- El bloqueo de MySQL serializa turnos por identidad incluso entre procesos. Con este diseño la transacción permanece abierta durante la llamada al proveedor. Se limita el tiempo del turno, el tiempo de espera de bloqueo y el número de llamadas. Consultas a MySQL que ya se enviaron se esperan antes de revertir cambios.

## API y demo local

La especificación para Swagger está disponible en [openapi.json](../src/interfaces/http/openapi.json) y en `GET /openapi.json`. Las rutas de conversación usan JSON con mensajes de hasta 1000 caracteres. `/health` indica que Express responde. `/ready` verifica MySQL y Qdrant y no certifica acceso a OpenAI.

En PowerShell, genera una credencial local sin mostrarla en la terminal. El modo de chat y el de embeddings deben coincidir. Asegúrate de haber ejecutado las migraciones, las semillas y la indexación del mock según el README.

```powershell
$localChatToken = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
$env:CHAT_REST_TOKENS = @{demo = $localChatToken} | ConvertTo-Json -Compress
$env:NODE_ENV = 'development'
$env:CHAT_PROVIDER = 'mock'
$env:EMBEDDING_PROVIDER = 'mock'
docker compose up -d --build --wait api
$chatHeaders = @{Authorization = "Bearer $localChatToken"}

function Send-FerreBotMessage($text, $base = 'http://127.0.0.1:3000') {
    $body = @{messageId = [guid]::NewGuid().ToString(); message = $text} | ConvertTo-Json -Compress
    Invoke-RestMethod "$base/api/v1/chat/messages" -Method Post -Headers $chatHeaders -ContentType 'application/json' -Body $body
}

Send-FerreBotMessage '¿Cuál es el horario de atención?'
Send-FerreBotMessage '¿Puedo pagar con Yape?'
Send-FerreBotMessage 'Quiero 3 cementos y 2 brochas' # S/ 102.50
Send-FerreBotMessage 'Cambia a 4 cementos' # S/ 131.00
Send-FerreBotMessage 'Cancela el carrito'
```

El entorno local ya configurado usa un token del principal `demo` en `.env`. Para reutilizarlo en otra sesión, asigna `$localChatToken = node --env-file=.env -p "JSON.parse(process.env.CHAT_REST_TOKENS).demo"` y construye `$chatHeaders` sin mostrar el valor.

Para probar una compra completa, prepara `ferrebot_test_chat` según la sección de pruebas. Inicia una segunda API en PowerShell, usando el perfil de MySQL de pruebas. La sesión permanece abierta mientras se ejecuta el servidor.

```powershell
$env:PORT = '3105'
$env:MYSQL_DATABASE = 'ferrebot_test_chat'
$env:CHAT_PROVIDER = 'mock'
$env:EMBEDDING_PROVIDER = 'mock'
node --env-file=.env --env-file=.env.test.local src/server.js
```

En la sesión que contiene la función y los encabezados, usa el puerto del servidor de pruebas. Si recibes el resumen vigente con `requiresDeliveryAck`, reconoce la entrega y envía una confirmación nueva.

```powershell
$isolatedChat = 'http://127.0.0.1:3105'
Send-FerreBotMessage 'Quiero 3 cementos y 2 brochas' $isolatedChat
$summary = Send-FerreBotMessage 'Nombre: Cliente Sintético; Celular: 900000102; Dirección: Vía Ficticia 101' $isolatedChat
$receipt = @{messageId = $summary.messageId} | ConvertTo-Json -Compress
Invoke-RestMethod "$isolatedChat/api/v1/chat/deliveries" -Method Post -Headers $chatHeaders -ContentType 'application/json' -Body $receipt
Send-FerreBotMessage 'Confirmo el pedido.' $isolatedChat
```

| Código HTTP | Uso |
| --- | --- |
| 200 | Turno procesado, acuse válido o respuesta recuperada. Una regla comercial puede impedir el pedido y se explica en la respuesta. |
| 400 / 401 | Entrada inválida o credencial ausente o inválida. |
| 404 / 409 | Resumen no encontrado, resumen obsoleto o ID de mensaje reutilizado con otro texto. |
| 413 / 429 | Cuerpo mayor al permitido o límite de tráfico. |
| 503 / 504 | Configuración o dependencia no disponible, límite de trabajo del modelo o timeout. |

## Activación de OpenAI y consumo

1. En el `.env` privado guarda `OPENAI_API_KEY` y configura `CHAT_PROVIDER=openai` y `EMBEDDING_PROVIDER=openai`. Descarta las variables temporales del modo mock de la sesión o abre otra. Mantén la configuración de autenticación REST en ese archivo. El modo mock se rechaza cuando `NODE_ENV=production`.
2. Conserva `OPENAI_CHAT_MODEL=gpt-6-luna` como valor inicial y revisa [las instrucciones de indexación real](RAG.md). Ejecuta `npm.cmd run rag:index` en la colección OpenAI cuando haya créditos. Luego verifica que `npm.cmd run rag:validate` confirme 11 puntos antes de probar el chat.
3. Prueba tres paráfrasis de horario, pago y entrega, y dos consultas ajenas al catálogo. Registra resultados pertinentes y calibración del umbral. Prueba además una consulta de stock, un pedido de varios productos en una base aislada y un intento de inyección. Anota qué herramientas eligió el modelo y los tokens de uso con evidencia anonimizada. Evita una batería masiva hasta revisar esos casos.

El valor inicial es 8 llamadas al proveedor, 8 llamadas locales, hasta 300 tokens de salida por respuesta, un reintento del SDK y 18 segundos por turno. El historial y el tamaño del transcript se limitan. Usa un proyecto y un presupuesto de OpenAI dedicados antes de activar el modo real. [Precios oficiales](https://developers.openai.com/api/docs/pricing)

## Pruebas locales y alcance

Las pruebas de chat usan `ferrebot_test_chat` en el [MySQL de pruebas](PERSISTENCE.md) y las colecciones aisladas de Qdrant del [PRP 003](RAG.md).

```powershell
@'
CREATE DATABASE IF NOT EXISTS ferrebot_test_chat CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON ferrebot_test_chat.* TO 'ferrebot_test'@'%';
'@ | docker exec -i ferrebot-prp002-test sh -ec 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=SOCKET -uroot'

npm.cmd run lint
npm.cmd test
npm.cmd run test:mysql
npm.cmd run test:qdrant
```

El contrato del PRP 005 se verificó con el SDK y un transporte simulado. La integración de esa etapa usó MySQL y Qdrant reales y generación y embeddings simulados.
