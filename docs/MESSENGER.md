# Canal Meta Messenger

Messenger usa el mismo servicio conversacional que REST. Express escucha en `127.0.0.1:3001` desde el host Docker y reserva `3000` para REST. MySQL y Qdrant siguen vinculados a localhost. El webhook está desactivado por defecto en la configuración de ejemplo. El entorno privado de prueba quedó habilitado en loopback durante el PRP 006.1.

```mermaid
sequenceDiagram
  participant M as Meta Messenger
  participant W as Webhook dedicado
  participant D as MySQL
  participant P as Procesador
  participant A as Núcleo de chat
  M->>W: POST firmado con mensaje
  W->>D: Valida y persiste el evento
  W-->>M: HTTP 200
  P->>D: Recupera el turno pendiente
  P->>A: Turno en canal messenger con página y PSID
  A-->>P: Respuesta y marca de resumen si aplica
  P->>D: Persiste los fragmentos
  P->>M: Send API
  M-->>P: Aceptación e identificador por fragmento
  M->>W: Acuse firmado con identificadores entregados
  W->>D: Persiste el acuse
  P->>A: Acredita la entrega del resumen completo
```

## Seguridad y procesamiento

- `GET /webhook` valida el modo de suscripción, el Verify Token con comparación en tiempo constante y el desafío numérico. Devuelve el desafío como texto plano. `POST /webhook` acepta JSON sin compresión de hasta 64 KiB y compara el HMAC-SHA256 de los bytes originales con `X-Hub-Signature-256` antes de decodificar el JSON. La página del lote y la página receptora deben coincidir con la configurada. Cualquier otra ruta devuelve 404. Cualquier otro método en la ruta devuelve 405.
- El lote útil se confirma en una transacción antes del HTTP 200. Se ignoran echoes, eventos ajenos al flujo, adjuntos sin texto y mensajes que exceden los 1000 caracteres admitidos por el chat. `messenger_events` deduplica por página e ID del evento. La identidad efectiva del cliente es página y PSID dentro del canal `messenger`. La cola ordena los turnos pendientes de cada usuario y un lock MySQL evita que dos procesadores trabajen simultáneamente para la misma página.
- El procesador se reanuda al arrancar. Persiste los fragmentos en `messenger_parts`, registra los IDs devueltos por Meta y borra las copias de texto de la cola cuando dejan de ser necesarias. El núcleo mantiene su historial y la idempotencia por identidad y mensaje. El trabajador vuelve a intentar errores temporales recuperables hasta dos veces, con esperas de 1 y 2 segundos. Durante la ejecución registra códigos de error fijos. Los logs del webhook excluyen cuerpos, URLs, firmas, PSID y tokens.
- El adaptador llama a `/{PAGE_ID}/messages` mediante HTTPS y un token bearer. Usa el tipo `RESPONSE` dentro de las 24 horas siguientes al mensaje del cliente. Envía fragmentos de hasta 2000 unidades UTF-16 y aplica un timeout de ocho segundos por intento. Solo reintenta envíos que Meta haya rechazado de forma explícita con HTTP 429. Ante un timeout, un 5xx o un reinicio con un envío en curso, conserva el estado incierto para revisión y evita el reenvío automático. El turno y sus operaciones comerciales siguen protegidos por idempotencia.
- Generar texto, lograr que Meta lo acepte y registrar un acuse de entrega son tres eventos distintos. Para presentar un resumen, el backend exige un acuse firmado que identifique cada fragmento aceptado, con la misma página y el mismo PSID. Al confirmar, la transacción comprueba el identificador y la versión del resumen vigente en esa conversación y exige una marca de tiempo posterior al acuse completo de ese resumen. Un acuse parcial, una escritura incompleta o un `watermark` sin identificadores dejan el pedido pendiente.

Referencias oficiales. [Verificación y firma de webhooks de Meta](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/) · [Campos de suscripción de Page](https://developers.secure.facebook.com/docs/graph-api/webhooks/reference/page/) · [Messenger Send API y ventana estándar](https://developers.facebook.com/documentation/business-messaging/messenger-platform/send-messages) · [Versiones de Graph API](https://developers.facebook.com/docs/graph-api/guides/versioning/) · [CLI de Ngrok](https://ngrok.com/docs/gateway/agent/cli)

## Configuración local

Completa `C:\Proyectos\ferrebot-ai\.env` en privado a partir de los nombres de `.env.example`. Mantén el archivo fuera de Git. El agente de Ngrok conserva su propio token fuera del repositorio.

- `MESSENGER_ENABLED=false` mantiene desactivado el canal. Cámbialo a `true` al autorizar la prueba.
- `META_WEBHOOK_PORT=3001` es el puerto exclusivo del webhook.
- `META_GRAPH_API_VERSION=v27.0` configura la versión de Graph.
- `META_APP_ID` es opcional y sirve de referencia para la aplicación de prueba.
- `META_PAGE_ID`, `META_APP_SECRET`, `META_PAGE_ACCESS_TOKEN` y `META_VERIFY_TOKEN` son obligatorios al activar el canal. Usa el ID numérico de la página vinculada, el App Secret de la misma app, el Page Access Token de esa página y el Verify Token elegido para el desafío.

Aplica las migraciones y recrea solo el contenedor API cuando MySQL y Qdrant ya estén sanos.

```powershell
npm.cmd run db:migrate
docker compose config --quiet
docker compose up -d --build --no-deps --wait api
docker compose ps
```

Después de habilitar el canal, este script verifica el desafío local y muestra solo el estado HTTP; lee el token directamente del archivo existente.

```powershell
@'
const url = new URL('http://127.0.0.1:' + (process.env.META_WEBHOOK_PORT || '3001') + '/webhook')
url.searchParams.set('hub.mode', 'subscribe')
url.searchParams.set('hub.verify_token', process.env.META_VERIFY_TOKEN)
url.searchParams.set('hub.challenge', '654321')
try {
  const response = await fetch(url)
  const verified = response.ok && await response.text() === '654321'
  console.log({ status: response.status, verified })
  if (!verified) process.exitCode = 1
} catch {
  console.error('Webhook local inaccesible')
  process.exitCode = 1
}
'@ | node --env-file=.env --input-type=module -
```

## Conexión real tras autorización

1. Resuelve primero la validación de credenciales pendiente que se describe abajo. Tras confirmarla y autorizar la prueba, abre PowerShell e introduce el dominio reservado de Ngrok sin esquema ni ruta.

   ```powershell
   $ngrokDomain = Read-Host 'Dominio reservado de Ngrok'
   Write-Output "Callback URL https://$ngrokDomain/webhook"
   ngrok http 127.0.0.1:3001 --url "https://$ngrokDomain" --inspect=false
   ```

2. En Meta Developers abre **FerreBot AI → Messenger → Configuración** y la sección de webhooks del objeto **Page**. Introduce la URL HTTPS que mostró el comando y en **Verify Token** usa el valor privado de `META_VERIFY_TOKEN`. Pulsa **Verificar y guardar**. En la configuración de la página vinculada a la app, suscribe `messages` y `message_deliveries`. Con el túnel activo, comprueba que `/health`, `/ready`, `/openapi.json` y `/api/v1/chat/messages` devuelvan 404. [Webhooks para páginas](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-pages/)
3. Mantén la aplicación en modo desarrollo. En **Roles de la app** confirma que la cuenta con la que abrirás Messenger figura como administrador, desarrollador o tester y que ya aceptó la invitación. Confirma que es la misma cuenta que puede interactuar con la página enlazada. El token de página requiere `pages_messaging`. La suscripción y la selección de página usan `pages_manage_metadata` y `pages_show_list`, según el flujo de Meta. [Inicio rápido de Messenger](https://developers.facebook.com/docs/messenger-platform/getting-started/quick-start)
4. Desde esa cuenta abre la conversación de la página FerreBot AI y envía `Hola` una vez. Confirma el saludo y luego consulta el horario. Para demostrar un pedido, antes prepara un inventario de pruebas separado y usa datos sintéticos. Solicita un resumen y comprueba el acuse con `mids` antes de enviar una confirmación en un turno posterior. Comprueba el pedido y el descuento una sola vez. Si Meta solo entrega `watermark`, registra esa limitación y pausa la demostración de confirmación. El presupuesto adicional de OpenAI para toda la prueba real es USD 0.25.
5. Al terminar, pulsa Ctrl+C en la consola de Ngrok. Restablece `MESSENGER_ENABLED=false` y recrea la API con `docker compose up -d --no-deps --wait api`.

La suscripción, los roles, la latencia, la forma efectiva del acuse y el recorrido desde una cuenta de Messenger se validarán durante la primera prueba autorizada.

## Validación local

```powershell
npm.cmd run lint
npm.cmd test
npm.cmd run test:mysql
npm.cmd run test:qdrant
docker compose config --quiet
```

Las suites usan Meta y OpenAI simulados. La integración Messenger usa un esquema `ferrebot_test_*` en MySQL real y una colección aislada de Qdrant para la FAQ. El recorrido de pedidos valida S/ 102.50 y S/ 131.00, confirmación posterior al acuse, inventario y duplicados. Las pruebas también cubren firma, tamaño y formato del webhook, fallos de dependencias, reinicio del trabajador, reintento acotado y rutas aisladas.

Resultados del 8 de diciembre de 2026

- ESLint sin errores. Aprobadas 75 pruebas generales, 49 de MySQL y 6 de Qdrant. Las suites agregaron 22 casos específicos de Messenger.
- Se detectó que un acuse de otro PSID podía ocupar la clave del acuse legítimo. Se incluyó el PSID en la clave de los acuses y la regresión verificó que la entrega legítima aún se pudiera acreditar.
- Compose validó la configuración y dejó API, MySQL y Qdrant saludables. Las migraciones 011 y 012 se aplicaron al MySQL local. La segunda ejecución registró 12 migraciones y cero cambios. Se conservaron los 10 SKU con sus campos originales y 57 existencias. Una lectura de Qdrant comprobó 11 puntos en `ferrebot_faq_openai`.
- En el puerto 3000, las sondas y OpenAPI devolvieron 200, los POST REST sin token devolvieron 401 y `/webhook` devolvió 404. En el puerto 3001, todas las rutas internas probadas devolvieron 404, PUT y HEAD sobre `/webhook` devolvieron 405, y GET y POST sobre esa ruta devolvieron 503 con el canal desactivado. El challenge con canal habilitado se verificó en la suite HTTP con credenciales simuladas.
- Se comprobó que `.env` está ignorado y fuera del índice de Git. En archivos de texto visibles para Git, respuestas inspeccionadas y los últimos 100 logs de API se buscaron valores privados locales disponibles y no se hallaron coincidencias. Se verificó que los proveedores locales siguen en `openai` y que Ngrok estaba inactivo. Hubo cero llamadas reales a Meta y OpenAI en esta etapa.
