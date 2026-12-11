import mysql from 'mysql2';

export async function checkMySql(config) {
  const timeout = config.READINESS_TIMEOUT_MS;
  const connection = mysql.createConnection({
    host: config.MYSQL_HOST,
    port: config.MYSQL_PORT,
    user: config.MYSQL_USER,
    password: config.MYSQL_PASSWORD,
    database: config.MYSQL_DATABASE,
    connectTimeout: timeout,
  });

  let deadline;
  try {
    await Promise.race([
      connection.promise().query('SELECT 1'),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('MySQL readiness timeout')), timeout);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    connection.destroy();
  }
}
