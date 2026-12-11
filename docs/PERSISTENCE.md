# Persistencia MySQL

Esta etapa implementa el esquema, el inventario inicial, los repositorios y la persistencia de identidad, historial, estado e idempotencia. Las transacciones que confirman pedidos y descuentan stock corresponden al PRP 004.

## Modelo entidad-relación

```mermaid
erDiagram
    USERS ||--o| CONVERSATIONS : tiene
    USERS ||--o{ INBOX_EVENTS : recibe
    CONVERSATIONS ||--o{ MESSAGES : registra
    CONVERSATIONS ||--o| CARTS : mantiene
    CONVERSATIONS ||--o{ ORDERS : registra
    MESSAGES o|--o| CARTS : resume
    MESSAGES ||--o| ORDERS : confirma
    CARTS ||--o{ CART_ITEMS : contiene
    PRODUCTS ||--o{ CART_ITEMS : referencia
    ORDERS ||--o{ ORDER_ITEMS : contiene
    PRODUCTS ||--o{ ORDER_ITEMS : referencia
```

Las claves que incluyen el propietario impiden enlazar mensajes, carritos y pedidos con conversaciones de otro usuario. Las relaciones se mantienen con referencias restrictivas y las tablas usan InnoDB y `utf8mb4`. Los identificadores externos distinguen mayúsculas y minúsculas.

## Diccionario de datos

- **`users`**. Identidad interna `id`, canal, identificador externo y fecha de creación. La pareja `(channel, external_id)` es única. Un mismo identificador externo puede existir en varios canales.
- **`products`**. SKU único, nombre, descripción, unidad, texto normalizado de búsqueda, `price DECIMAL(10,2)` y `stock INT`. Las restricciones impiden precio o stock negativos. La búsqueda devuelve candidatos y conserva las ambigüedades.
- **`conversations`**. Una por identidad interna. Guarda `state` como objeto JSON y `greeted_at` como marca opcional del primer saludo. La pareja única `(id, user_id)` asegura la propiedad al enlazar las tablas hijas.
- **`messages`**. Contenido, rol, identificador externo opcional y fecha. `(user_id, external_message_id)` deduplica mensajes externos. `(conversation_id, id)` permite recuperar el historial con cursor y vincular mensajes de resumen y confirmación. El repositorio entrega páginas en orden cronológico.
- **`carts`**. Un carrito por conversación. Guarda datos provisionales de entrega, versión y mensaje del resumen vigente. La versión de un resumen vigente coincide con la del carrito. Los cambios que invaliden un resumen deben incrementar la versión y limpiar las dos referencias al resumen en la misma escritura.
- **`cart_items`**. Clave primaria `(cart_id, product_id)`, índice por producto y cantidad entera positiva. El inventario permanece en `products`.
- **`orders`**. Guarda el total `DECIMAL(22,2)`, la versión del carrito, los datos de entrega capturados y el mensaje de confirmación de la misma conversación. La confirmación solo se puede usar una vez por usuario. El índice `(conversation_id, user_id, id)` sirve para consultar pedidos por propietario.
- **`order_items`**. Clave primaria `(order_id, product_id)`, índice por producto, nombre y unidad capturados, cantidad positiva, precio unitario `DECIMAL(10,2)` y subtotal generado `DECIMAL(20,2)`. El motor de pedidos deberá validar el total de las líneas dentro de la misma transacción.
- **`inbox_events`**. Clave única `(user_id, external_event_id)`, SHA-256 del contenido, estado, intentos y resultado JSON opcional. El índice `(status, id)` permite recorrer la bandeja por estado. El repositorio distingue un reintento con el mismo contenido de un identificador reutilizado con otro hash.
- **`schema_migrations`**. Versión, nombre, SHA-256 del archivo SQL y fecha de aplicación. El bloqueo de sesión serializa ejecutores concurrentes. Cada archivo contiene una sola creación de tabla idempotente, para permitir reanudar si MySQL aplicó el DDL antes de que se registrara la versión. Las versiones aplicadas se conservan tal como se publicaron y los cambios futuros agregan versiones.

## Uso de los repositorios

`createPersistence(pool)` reúne los repositorios y resuelve identidad y conversación en una transacción. `transaction` entrega repositorios y la conexión asociados a la misma transacción. Las escrituras hacen rollback si el trabajo falla. `mysql2` devuelve los importes decimales como cadenas y los repositorios usan parámetros para los valores. La autenticación del usuario efectivo y la serialización de turnos con el proveedor de IA corresponden al PRP 005. Las reglas de cantidades en texto, validación del resumen vigente y bloqueo ordenado de stock se incorporarán en el PRP 004.

Las migraciones y el inventario se aplican con `npm.cmd run db:migrate` y `npm.cmd run db:seed`. Un SKU existente conserva sus valores. La unidad se almacena en singular y la presentación original se conserva en el nombre del producto.

`/health` sigue verificando Express. `/ready` verifica conectividad con MySQL y Qdrant. Revisar el requisito de versión de esquema cuando se incorporen rutas que lo necesiten.

## Pruebas con un MySQL separado

Si ya existe el contenedor de pruebas, conserva su volumen y su configuración. Para crear un entorno nuevo desde PowerShell, usa un perfil local ignorado por Git con contraseñas generadas para pruebas:

```powershell
if (Test-Path -LiteralPath '.env.test.local') { throw 'Conserva el perfil existente.' }
$testPassword = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
$testRootPassword = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
@"
MYSQL_HOST=127.0.0.1
MYSQL_PORT=33306
MYSQL_DATABASE=ferrebot_test
MYSQL_USER=ferrebot_test
MYSQL_PASSWORD=$testPassword
MYSQL_ROOT_PASSWORD=$testRootPassword
MYSQL_SERVER_PUBLIC_KEY_FILE=./mysql-prp002-test-public.pem
QDRANT_URL=http://127.0.0.1:36333
"@ | Set-Content -LiteralPath '.env.test.local' -Encoding utf8NoBOM

docker run -d --name ferrebot-prp002-test --publish 127.0.0.1:33306:3306 --mount type=volume,source=ferrebot-prp002-test-data,target=/var/lib/mysql --env-file .env.test.local mysql:8.4.9
docker run -d --name ferrebot-prp002-qdrant --publish 127.0.0.1:36333:6333 --mount type=volume,source=ferrebot-prp002-qdrant-data,target=/qdrant/storage qdrant/qdrant:v1.17.1
```

Cuando MySQL finalice la inicialización, crea los tres esquemas adicionales en ese mismo contenedor. Comprueba la disponibilidad de Qdrant y copia la clave RSA pública de MySQL antes de ejecutar la suite. En contenedores de prueba existentes, conserva sus credenciales y adapta el usuario de los `GRANT` y la URL al perfil que ya usas.

```powershell
$schemaSetup = @'
CREATE DATABASE IF NOT EXISTS ferrebot_test_orders CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE IF NOT EXISTS ferrebot_test_chat CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE IF NOT EXISTS ferrebot_test_messenger CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON ferrebot_test_orders.* TO 'ferrebot_test'@'%';
GRANT ALL PRIVILEGES ON ferrebot_test_chat.* TO 'ferrebot_test'@'%';
GRANT ALL PRIVILEGES ON ferrebot_test_messenger.* TO 'ferrebot_test'@'%';
'@
$schemaSetup | docker exec -i ferrebot-prp002-test sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot'
if ($LASTEXITCODE -ne 0) { throw 'No se prepararon los esquemas de prueba.' }
docker cp ferrebot-prp002-test:/var/lib/mysql/public_key.pem ./mysql-prp002-test-public.pem
Invoke-RestMethod 'http://127.0.0.1:36333/readyz'
npm.cmd run test:mysql
```

La clave pública configurada permite autenticación completa de MySQL en localhost sin recuperar una clave sobre una conexión sin verificar. Para conexiones remotas se requiere una configuración TLS adecuada. La imagen crea `ferrebot_test` y concede acceso a ese primer esquema. Las cuatro suites aplican las migraciones y escriben datos sintéticos solo en sus esquemas de prueba. Las de chat y Messenger indexan las FAQ en el Qdrant de pruebas con embeddings simulados. Para ejecutar también `test:qdrant` en esa instancia, usa `$env:QDRANT_URL = 'http://127.0.0.1:36333'` antes de lanzar el comando.
