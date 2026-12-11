# Registro del PRP 001

Validación local realizada el 8 de diciembre de 2026 en Windows con PowerShell 7.6.9, Node.js 24.21.0, npm 11.19.0, Docker Engine 29.10.1 y Docker Compose 5.8.1.

## Decisiones técnicas

- `src/server.js` valida el entorno, conecta las sondas y abre el puerto. `src/app.js` monta Express y acepta las sondas como dependencias para que Supertest pueda probar el contrato HTTP. La comprobación de disponibilidad consulta MySQL y Qdrant en paralelo con un límite configurable.
- Express usa Helmet, una lista de orígenes CORS exactos, límite por IP, JSON de hasta 16 KiB y errores con código e identificador de solicitud. Pino registra método, estado, duración e identificador. El middleware HTTP omite cuerpos, cabeceras, consultas y mensajes de excepción.
- Compose publica solo en localhost y conserva los datos en volúmenes nombrados. MySQL ejecuta `SELECT 1` con el usuario de aplicación, Qdrant comprueba `/readyz` y el contenedor de la API consulta su propio `/ready`. La imagen de la API ejecuta Node con UID 1000 y utiliza un contexto de construcción limitado a los manifiestos de npm y `src/`.
- El arranque valida que la contraseña del usuario de aplicación MySQL esté configurada. Si la conexión falla, Express sigue sirviendo `/health` y `/ready` devuelve 503. Las claves de OpenAI y Meta se incorporarán en sus respectivos PRPs. La versión del esquema y la existencia del índice FAQ se validarán en sus etapas.

## Archivos

- Ejecución y dependencias en `package.json`, `package-lock.json`, `src/config/`, `src/app.js`, `src/server.js`, `src/application/readiness.js`, `src/interfaces/http/errors.js` y las sondas de `src/infrastructure/`.
- Entorno reproducible en `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.gitignore` y `.env.example`. Se generó un `.env` local ignorado con contraseñas distintas para MySQL root y el usuario de aplicación.
- Validación en `eslint.config.js`, `vitest.config.js`, `tests/` y `.github/workflows/ci.yml`.
- Estructura reservada para los siguientes PRPs en `src/domain/`, `src/prompts/`, `src/infrastructure/openai/`, `src/infrastructure/meta/`, `migrations/` y `seeds/`.
- Instrucciones en `README.md`, `START-HERE.md` y `docs/ARCHITECTURE.md`. Los PRPs 002 a 007 incorporan los ajustes del diagnóstico. El PRP 007 exige entregar el repositorio en GitHub y adjuntar un Word o PDF con el flujo completo.

## Evidencia

- `npm.cmd ci` instaló 226 paquetes desde el lockfile y reportó cero vulnerabilidades en esa ejecución. La compilación de la API también completó `npm ci --omit=dev`.
- `npm.cmd run lint` terminó con código 0. `npm.cmd test` aprobó 21 pruebas en dos archivos. Cubren validación de entorno, encabezados, CORS, rate limiting, errores HTTP, omisión de datos sensibles en logs y contratos de salud.
- `docker compose config --quiet` y `docker compose up -d --build --wait --wait-timeout 150` terminaron con código 0. `docker compose ps` mostró `api`, `mysql` y `qdrant` en estado `healthy`, con puertos locales 3000, 3306 y 6333.
- MySQL autenticó al usuario de aplicación en la base `ferrebot` y devolvió versión 8.4.9 y resultado 1. Qdrant v1.17.1 respondió HTTP 200 en `/readyz` y `/collections`. La lista de colecciones estaba vacía.
- Express en el contenedor devolvió HTTP 200 en `/health` y `/ready`. Se arrancó además el servidor desde Node en el host con ambas bases Docker. Con ambas disponibles devolvió 200 en ambos endpoints. Al apuntar cada sonda por separado a un puerto inaccesible, devolvió 503 en `/ready`, identificó la dependencia afectada y mantuvo 200 en `/health`. Los contenedores de las bases siguieron activos durante la prueba.
- `git check-ignore` confirmó que `.env`, el texto fuente del examen y los ejemplos de credenciales, documentos privados, logs y temporales quedan ignorados. `.env.example` aparece entre los archivos publicables.
