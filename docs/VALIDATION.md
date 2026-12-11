# Validación de la entrega

## Resultados del cierre técnico

| Comprobación | Resultado |
| --- | --- |
| Suite general | 93 de 93 |
| Integración MySQL 8.4.9 | 76 de 76, esquemas aislados y proveedores simulados |
| Integración Qdrant v1.17.1 | 6 de 6, instancia aislada y embeddings simulados |
| ESLint y `docker compose config --quiet` | Aprobados |
| Instalación limpia y auditoría npm | Instalación desde el lockfile y cero avisos en el registro consultado durante la auditoría |
| Sondas locales | HTTP 200 en salud, disponibilidad y OpenAPI. HTTP 401 en REST sin token. HTTP 404 para rutas internas en el puerto del webhook |

El cierre técnico conservó el catálogo base con 10 productos, 57 existencias y cero pedidos. La demostración anterior de Messenger registró un único pedido de prueba en un esquema independiente por S/ 102.50, con dos líneas y descuento de cinco unidades. Se verificó que su acuse de entrega fue anterior a la confirmación. La reevaluación reprodujo en infraestructura aislada un fallo de interrupción y comprobó el bloqueo de confirmaciones prematuras tras corregirlo. [Regresión del canal](../tests/messenger.mysql.js#L292)

## Trazabilidad funcional

| Capacidad evaluada | Evidencia |
| --- | --- |
| Etapa 1 · API Express, autenticación, errores y aislamiento | [Contrato OpenAPI](../src/interfaces/http/openapi.json), [pruebas HTTP](../tests/http.test.js), [integración REST](../tests/chat.mysql.js) |
| Etapa 1 · Saludo inicial, lenguaje contextual, historial y FAQ | [Servicio de chat](../src/application/chat.js), [integración REST](../tests/chat.mysql.js), [pruebas Qdrant](../tests/knowledge.qdrant.js) |
| Etapa 1 · Precios y existencias en MySQL, pedidos de varios productos, datos y confirmación | [Motor de pedidos](../src/application/orders.js), [regresión transaccional](../tests/orders.mysql.js) |
| Etapa 1 · OpenAI, prompting, recuperación vectorial y selección de herramientas | [Adaptador](../src/infrastructure/openai/chat.js), [contrato probado](../tests/chat.test.js), [validación previa real](OPENAI-VALIDATION.md) |
| Etapa 2 · Recepción y respuesta en Messenger | [Webhook](../src/interfaces/http/webhook.js), [pruebas del canal](../tests/messenger.mysql.js), [validación del canal](MESSENGER.md#validación-local) |

La suite general de GitHub Actions usa simulaciones y sondas de infraestructura. Las pruebas MySQL y Qdrant se ejecutan por separado según el README. Para Messenger real, la demostración requiere cuentas autorizadas en modo desarrollo y un túnel temporal. Un `watermark` sin identificadores de los fragmentos deja la confirmación pendiente.
