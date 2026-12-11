import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

export function createMySqlPool(config) {
  const keyFile = config.MYSQL_SERVER_PUBLIC_KEY_FILE;
  return mysql.createPool({
    host: config.MYSQL_HOST,
    port: config.MYSQL_PORT,
    user: config.MYSQL_USER,
    password: config.MYSQL_PASSWORD,
    database: config.MYSQL_DATABASE,
    connectTimeout: config.READINESS_TIMEOUT_MS,
    connectionLimit: 8,
    queueLimit: 32,
    charset: 'UTF8MB4_0900_AI_CI',
    timezone: 'Z',
    decimalNumbers: false,
    serverPublicKey: keyFile ? readFileSync(keyFile, 'utf8') : undefined,
  });
}

export async function withTransaction(pool, work, { lockWaitSeconds } = {}) {
  const connection = await pool.getConnection();
  try {
    if (lockWaitSeconds) {
      await connection.execute('SET SESSION innodb_lock_wait_timeout = CAST(? AS UNSIGNED)', [lockWaitSeconds]);
    }
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      connection.destroy();
      throw new AggregateError(
        [error, rollbackError],
        'Falló la transacción y su rollback',
        { cause: rollbackError },
      );
    }
    throw error;
  } finally {
    if (lockWaitSeconds) {
      try {
        await connection.query('SET SESSION innodb_lock_wait_timeout = DEFAULT');
      } catch {
        connection.destroy();
      }
    }
    connection.release();
  }
}
