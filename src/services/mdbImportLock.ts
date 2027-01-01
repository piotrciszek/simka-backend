// Blokada równoległych importów MDB. Osobny plik, bo korzystają z niej import (zakłada
// i zwalnia) oraz historia (sprawdza, czy import w tle jeszcze żyje).
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import pool from '../config/db';

// Blokady GET_LOCK są wspólne dla całego serwera MySQL (na hostingu współdzielonym także dla
// obcych baz), dlatego w nazwie jest nazwa naszej bazy. Nazwa może mieć najwyżej 64 znaki
export const IMPORT_LOCK_NAME_SQL = "LEFT(CONCAT('mdb_import.', DATABASE()), 64)";

export async function tryAcquireImportLock(connection: PoolConnection): Promise<boolean> {
  // Timeout 0 — nie czekamy w kolejce, od razu odpowiadamy 409
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT GET_LOCK(${IMPORT_LOCK_NAME_SQL}, 0) AS acquired`,
  );
  return Number(rows[0]?.acquired) === 1;
}

// Zwalnia blokadę i dopiero potem oddaje połączenie do puli. Pula nie zamyka połączeń,
// więc po samym release() blokada zostałaby założona
export async function releaseImportLock(connection: PoolConnection): Promise<void> {
  try {
    await connection.query(`SELECT RELEASE_LOCK(${IMPORT_LOCK_NAME_SQL})`);
    connection.release();
  } catch (error) {
    console.error('Błąd zwalniania blokady importu MDB:', error);
    // Zamknięcie połączenia zwalnia blokadę po stronie MySQL
    connection.destroy();
  }
}

export async function isImportLockHeld(): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT IS_USED_LOCK(${IMPORT_LOCK_NAME_SQL}) AS owner`,
  );
  return (rows[0]?.owner ?? null) !== null;
}
