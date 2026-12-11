import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

const directory = new URL('../../../migrations/', import.meta.url);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function loadMigrations() {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  if (!names.length || names.some((name, index) => {
    const version = String(index + 1).padStart(3, '0');
    return !new RegExp(`^${version}_[a-z][a-z0-9_]*\\.sql$`).test(name);
  })) {
    throw Object.assign(new Error('Los archivos de migración deben tener versiones consecutivas'), {
      code: 'INVALID_MIGRATION_SEQUENCE',
    });
  }
  return Promise.all(names.map(async (name) => {
    const sql = (await readFile(new URL(name, directory), 'utf8')).replaceAll('\r\n', '\n');
    return { version: Number(name.slice(0, 3)), name, checksum: sha256(sql), sql };
  }));
}

export async function applyMigrations(pool) {
  const migrations = await loadMigrations();
  const connection = await pool.getConnection();
  let lock;
  try {
    const [[{ database_name }]] = await connection.execute('SELECT DATABASE() AS database_name');
    const lockName = sha256(`ferrebot:migrate:${database_name}`);
    const [[{ acquired }]] = await connection.execute('SELECT GET_LOCK(?, 15) AS acquired', [lockName]);
    if (acquired !== 1) {
      throw Object.assign(new Error('No se obtuvo el bloqueo de migraciones'), {
        code: 'MIGRATION_LOCK_UNAVAILABLE',
      });
    }
    lock = lockName;

    await connection.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INT UNSIGNED PRIMARY KEY,
        name VARCHAR(191) NOT NULL UNIQUE,
        checksum CHAR(64) NOT NULL,
        applied_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
      ) ENGINE=InnoDB
    `);
    const [history] = await connection.execute(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
    );
    for (const [index, row] of history.entries()) {
      const migration = migrations[index];
      if (!migration || row.version !== migration.version
        || row.name !== migration.name || row.checksum !== migration.checksum) {
        throw Object.assign(new Error(`El historial de migraciones no coincide en la versión ${row.version}`), {
          code: 'MIGRATION_HISTORY_MISMATCH',
        });
      }
    }

    const applied = [];
    for (const { sql, version, name, checksum } of migrations.slice(history.length)) {
      await connection.query(sql);
      await connection.execute(
        'INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
        [version, name, checksum],
      );
      applied.push(name);
    }
    return { applied, total: migrations.length };
  } finally {
    try {
      if (lock) await connection.execute('SELECT RELEASE_LOCK(?)', [lock]);
    } catch {
      connection.destroy();
    } finally {
      connection.release();
    }
  }
}
