# Validación de OpenAI real

Durante el desarrollo se indexaron las once FAQ en una colección con `text-embedding-3-small`, 1536 dimensiones y distancia coseno. La segunda indexación mantuvo las once entradas y evitó una regeneración de embeddings. Se comprobaron paráfrasis de consultas de horarios, pagos, entrega y productos.

En la muestra de calibración de doce consultas, las nueve coincidencias esperadas quedaron por encima de 0.56 y las tres consultas sin información sustentada quedaron por debajo. El umbral se aplica al perfil validado con GPT-6 Luna para chat y `text-embedding-3-small` para recuperación. La muestra tiene un alcance acotado al catálogo de FAQ proporcionado.

En Responses API se observó que el modelo eligió herramientas para recuperar FAQ, consultar catálogo y stock y gestionar el carrito. La validación transaccional y la identificación del usuario las ejecuta el backend. Las pruebas automatizadas reproducibles usan dobles de transporte y vectores simulados. [Configuración real](RAG.md#activación-de-openai-cuando-haya-acceso) · [Contrato probado](../tests/chat.test.js)
