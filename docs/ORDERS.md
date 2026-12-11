# Motor transaccional de pedidos

El servicio de aplicación `createOrderService(persistence)` recibe el ámbito efectivo del usuario y su conversación desde el backend. La identidad se resuelve por canal e identificador externo. El servicio devuelve importes en PEN como cadenas de dos decimales. Los precios y el stock salen de MySQL. El total suma los subtotales de los productos y el resumen omite cargos o descuentos que el examen no define.

## Contratos para el agente

Los nombres corresponden a la futura integración del PRP 005. Los argumentos de herramientas pasan por los esquemas del dominio. El canal inyecta `{ userId, conversationId }` y conserva los identificadores de resumen y mensaje fuera de los argumentos generados por el modelo.

- **`search_products` → `searchProducts({ query })`.** Devuelve `found`, `ambiguous` o `not_found` y los candidatos reales. Admite SKU, nombre, fragmentos, acentos y alias locales como «flexómetro» o «varilla corrugada». Si hay varios candidatos, el agente pide aclaración.
- **`check_stock` → `checkStock({ productId, quantity? })`.** Devuelve el precio, stock y disponibilidad para una cantidad concreta. Por defecto consulta una unidad.
- **`get_cart` → `getCart(scope)`.** Devuelve versión, identificador del resumen registrado, líneas, total y campos de entrega pendientes. Los valores personales quedan en la base.
- **`update_cart` → `updateCart(scope, { items?, removeProductIds? })`.** Cada elemento de `items` tiene `productId` y una cantidad final entera entre 1 y 1000. Se permite un máximo de 30 productos distintos. Quitar una línea usa `removeProductIds`. Un lote con operaciones repetidas o inválidas se rechaza completo.
- **`cancel_cart` → `cancelCart(scope)`.** Limpia el carrito y sus datos provisionales de entrega.
- **`save_customer_data` → `saveCustomerData(scope, { fullName?, phone?, address? })`.** Guarda uno o más campos. El nombre requiere al menos dos partes y el celular peruano se normaliza como cadena con prefijo `+51`. Devuelve el estado de completitud sin reproducir los valores.
- **`get_order_summary` → `getOrderSummary(scope)`.** Genera el borrador con texto listo para entregar, versión, precios, disponibilidad, subtotales y total. Puede presentar un resumen y solicitar los datos que falten.
- **`confirm_order` → `confirmOrder(scope, { summaryId, inboundMessageId })`.** La futura herramienta recibe argumentos vacíos. El backend aporta los dos IDs desde el estado de la conversación y el mensaje autenticado. La operación devuelve `{ status, orderId, total, currency }`.

El backend puede consultar un pedido con `getOrder(scope, orderId)`. La consulta verifica el propietario e incluye las líneas con precios históricos.

## Entrega y confirmación

`recordPresentedSummary(scope, { version, deliveredText })` es una operación interna del canal. Debe llamarse después de entregar el texto exacto generado por `getOrderSummary`. Valida la versión y recalcula el resumen. Luego guarda el mensaje asistente y su instantánea en una sola transacción. Un reintento con el mismo texto vigente recupera su identificador.

Una confirmación nueva requiere el último mensaje entrante persistido por el canal, con identificador externo, rol de usuario y posición posterior al resumen registrado. Se aceptan respuestas explícitas como «Confirmo el pedido». Un «sí» aislado, una pregunta, un rechazo o una frase que combina confirmación con cambios requieren aclaración. Los cambios efectivos de líneas o datos de entrega incrementan la versión y limpian la referencia vigente. Si cambia el catálogo entre la entrega y la confirmación, la transacción invalida ese resumen y devuelve `CATALOG_CHANGED`. El canal debe preparar y entregar otro resumen y esperar otro mensaje.

```mermaid
sequenceDiagram
    participant C as Cliente
    participant F as Backend del canal
    participant P as Motor de pedidos
    participant D as MySQL
    F->>P: Preparar resumen
    P->>D: Leer carrito, precios y stock
    P-->>F: Texto y versión
    F-->>C: Entregar texto
    F->>P: Registrar entrega
    P->>D: Guardar mensaje e instantánea
    C->>F: Confirmo el pedido
    F->>D: Persistir mensaje entrante
    F->>P: Confirmar con IDs de confianza
    P->>D: Bloquear conversación, carrito y productos
    alt Resumen y catálogo vigentes
        P->>D: Insertar pedido, descontar stock y cerrar carrito
        P-->>F: Identificador del pedido
    else Precio o stock cambió
        P->>D: Invalidar resumen
        P-->>F: Solicitar nuevo resumen y confirmación
    end
```

## Transacción e idempotencia

La migración `010_order_summaries.sql` añade la instantánea del resumen entregado y su vínculo único con el pedido. Las claves vinculan el mensaje y la conversación del propietario. La tabla `orders` conserva su unicidad por usuario y mensaje de confirmación.

La confirmación bloquea primero la conversación del propietario y después el carrito. Las filas de producto se bloquean por ID ascendente con `SELECT ... FOR UPDATE`. Se compara la instantánea con cantidades, nombres, unidades, precios y stock actuales. Al confirmar se registran cabecera y líneas históricas, se descuenta stock con una condición de suficiencia, se vincula el pedido al resumen y se limpia el carrito. MySQL confirma todas esas escrituras juntas o las revierte. Los cálculos usan céntimos con `BigInt` y las cantidades e importes persistidos conservan sus restricciones MySQL.

Dos confirmaciones del mismo usuario se serializan. Una confirmación válida repetida para un resumen registrado recupera el pedido enlazado aunque el carrito ya esté vacío. Entre usuarios, el orden de bloqueo de productos evita adquirir las mismas filas en sentidos opuestos. La base impide el stock negativo mediante validación bajo bloqueo y una restricción `CHECK`.

Los fallos de negocio se exponen como `OrderError` con código y mensaje. Entre ellos están `PRODUCT_NOT_FOUND`, `INSUFFICIENT_STOCK`, `CUSTOMER_INCOMPLETE`, `SUMMARY_REQUIRED`, `SUMMARY_STALE`, `EXPLICIT_CONFIRMATION_REQUIRED` y `CATALOG_CHANGED`. Un fallo de persistencia devuelve `ORDER_STORAGE_UNAVAILABLE` sin detalles del conector.

## Validación local

La regresión de MySQL usa `ferrebot_test`. Las pruebas de pedidos usan `ferrebot_test_orders` en el servidor de pruebas. El usuario de prueba necesita permisos en ambos esquemas. Si ya existe el contenedor de pruebas descrito en [PERSISTENCE.md](PERSISTENCE.md), crea el esquema adicional con su administrador local. Los fixtures de pedidos son sintéticos y las variaciones de precio y stock se reinician en el esquema de pedidos.

```powershell
@'
CREATE DATABASE IF NOT EXISTS ferrebot_test_orders CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON ferrebot_test_orders.* TO 'ferrebot_test'@'%';
'@ | docker exec -i ferrebot-prp002-test sh -ec 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=SOCKET -uroot'

npm.cmd run lint
npm.cmd test
npm.cmd run test:mysql
npm.cmd run test:qdrant
```
