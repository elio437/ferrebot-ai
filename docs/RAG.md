# Recuperación de preguntas frecuentes

El catálogo [faq.js](../src/domain/faq.js) conserva las once preguntas y respuestas del examen. El original las presenta sin números. Los IDs 1–11 siguen ese orden. Los IDs 1–5 corresponden a productos, 6–8 a servicios y 9–11 a horarios. MySQL conserva los precios y el stock vigentes. El catálogo vectorial solo recibe FAQ autorizadas e información de su origen.

## Embeddings y Qdrant

```mermaid
flowchart LR
  F[Catálogo de FAQ] --> I[Indexación]
  I --> E[Interfaz de embeddings]
  E --> O[SDK de OpenAI]
  E --> M[Mock determinista]
  I --> Q[(Colección Qdrant del perfil)]
  S[Servicio search] --> E
  S --> Q
  Q --> R[FAQ con puntuación y fuente]
```

- Cada proveedor declara `provider`, `model` y `dimensions`, y devuelve un vector por texto. OpenAI es el único proveedor real. El SDK oficial usa `text-embedding-3-small` y 1536 dimensiones de forma predeterminada. La configuración permite cambiar el modelo de OpenAI de la familia `text-embedding-3` y sus dimensiones dentro del rango admitido. [Guía oficial de embeddings](https://developers.openai.com/api/docs/guides/embeddings)
- `lexical-hash-v1` transforma palabras en un vector determinista de 256 dimensiones para desarrollo y pruebas. Selecciónalo explícitamente con `EMBEDDING_PROVIDER=mock`. En producción se rechaza ese ajuste. Al solicitar indexación o búsqueda con OpenAI y sin clave, se devuelve `OPENAI_CONFIG`.
- Qdrant usa distancia coseno y un espacio independiente por proveedor. El prefijo por defecto genera `ferrebot_faq_mock` y `ferrebot_faq_openai`. La colección guarda proveedor, modelo, dimensiones y versión de esquema como metadatos. La aplicación valida estos metadatos y la configuración vectorial antes de escribir o buscar. [Referencia de colecciones de Qdrant 1.17](https://api.qdrant.tech/v-1-17-x/api-reference/collections/create-collection)
- Cada vector se calcula a partir de la pregunta y su respuesta. El ID estable y la huella SHA-256 del contenido permiten omitir vectores vigentes. La indexación escribe en un lote los puntos que faltan o cambiaron y verifica la confirmación de Qdrant. Una colisión de ID con otro origen se reporta como conflicto. La validación comprueba el recuento exacto, los IDs, el contenido y los vectores almacenados.
- `search({ query, category, topK, threshold })` recibe una consulta de hasta 1000 caracteres. Filtra por fuente y categoría opcional y devuelve ID, pregunta, respuesta y puntuación. El valor inicial es top-k 3 y umbral 0.35. El entorno local con OpenAI usa el umbral calibrado de 0.56. Una búsqueda correcta sin coincidencias devuelve `[]`. Una caída, una clave ausente o un índice incompatible producen un error con código. El servicio queda disponible para la herramienta `search_knowledge` del PRP 005. [Referencia de consultas vectoriales de Qdrant 1.17](https://api.qdrant.tech/v-1-17-x/api-reference/search/query-points)
- Qdrant usa un timeout por intento con valor inicial de 2500 ms. El SDK de OpenAI usa 10000 ms por intento. `RAG_MAX_RETRIES` vale 1 por defecto y admite de 0 a 2. Los 4xx de autenticación o incompatibilidad requieren corregir la configuración. Los cuerpos de error externos y las claves quedan fuera de la salida del CLI. Las consultas se usan para la recuperación y el servicio no las guarda en Qdrant.

## Operación local con mock

```powershell
docker compose up -d --wait qdrant
$env:EMBEDDING_PROVIDER = 'mock'
npm.cmd run rag:index
npm.cmd run rag:validate
npm.cmd run rag:search -- '¿Qué métodos de pago aceptan?'
npm.cmd run test:qdrant
```

La integración utiliza `ferrebot_faq_test_prp003_mock` y `ferrebot_faq_test_prp003_openai`. Las dos colecciones de pruebas se conservan para repetir la suite. La colección de pruebas de OpenAI verifica el aislamiento y permanece vacía.

## Activación de OpenAI cuando haya acceso

Define `OPENAI_API_KEY` en el archivo local `.env`, que Git ignora. Selecciona `EMBEDDING_PROVIDER=openai`, confirma `OPENAI_EMBEDDING_MODEL=text-embedding-3-small` y `OPENAI_EMBEDDING_DIMENSIONS=1536` y cambia `RAG_SCORE_THRESHOLD` de 0.35 a **0.56**. El valor de la plantilla, 0.35, corresponde al mock. Usa una sesión nueva de PowerShell o quita el ajuste temporal de mock de la sesión para que se lea `.env`.

```powershell
npm.cmd run rag:prepare
npm.cmd run rag:index
npm.cmd run rag:validate
npm.cmd run rag:search -- '¿Puedo pagar con Yape?'
```

`rag:prepare` y `rag:validate` solo consultan Qdrant. Una primera indexación con OpenAI y las búsquedas de ese modo envían solicitudes al servicio. Si cambias de modelo o dimensión, configura un `RAG_COLLECTION_PREFIX` nuevo y ejecuta la secuencia sobre la colección nueva. La colección anterior queda disponible. En el mismo perfil, una segunda indexación conserva los puntos vigentes.
