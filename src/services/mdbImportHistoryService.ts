import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import pool from '../config/db';
import {
  MDB_IMPORT_TABLES,
  type MdbImportDetails,
  type MdbImportErrorCode,
  type MdbImportStatus,
  type MdbImportTableName,
  type MdbImportTableStatus,
} from '../types/mdbImport';
import type { MdbSeasonInfo } from './mdbData';
import { IMPORT_LOCK_NAME_SQL, isImportLockHeld } from './mdbImportLock';
import { compareMdbStates } from './mdbStateOrder';

// Pula albo pojedyncze połączenie — import przekazuje swoje połączenie, żeby zapis historii
// trafił do tej samej transakcji co dane
type QueryExecutor = Pick<PoolConnection, 'execute'>;

// mdb_imports.error_message to VARCHAR(1000)
const ERROR_MESSAGE_LIMIT = 1000;

export interface MdbImportRecord {
  extractionId: string;
  season: number | null;
  seasonDay: number | null;
  lastPlayedDay: number | null;
  // 'success' powstaje tylko przez markImportSuccess, w transakcji z danymi
  status: 'running' | 'failed';
  importedBy: number | null;
  sourceFilename: string | null;
  csvExported: boolean;
  errorCode: MdbImportErrorCode | null;
  errorMessage: string | null;
}

interface ImportedStateRow extends RowDataPacket {
  season: number;
  seasonDay: number;
}

interface ImportRow extends RowDataPacket {
  id: number;
  extractionId: string;
  status: MdbImportStatus;
  season: number | null;
  seasonDay: number | null;
  lastPlayedDay: number | null;
  fileStage: string | null;
  warnings: string | string[] | null;
  errorCode: MdbImportErrorCode | null;
  errorMessage: string | null;
  backupDirectory: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}

interface ImportTableRow extends RowDataPacket {
  name: string;
  status: MdbImportTableStatus;
  rowsWritten: number;
  rowsDeleted: number;
}

interface IdRow extends RowDataPacket {
  id: number;
}

/**
 * Jedyne miejsce z regułą "czy import trzeba potwierdzić" — korzysta z niej extract
 * (podpowiedź dla UI) i import (właściwa kontrola), więc nie mogą się rozjechać.
 * Potwierdzenie jest potrzebne, gdy plik NIE jest nowszy niż ostatni udany import.
 */
export function requiresOverwriteConfirmation(
  file: MdbSeasonInfo,
  lastImport: MdbSeasonInfo | null,
): boolean {
  // Kolejność dni w sezonie nie jest liczbowa — patrz mdbStateOrder.ts
  return lastImport !== null && compareMdbStates(file, lastImport) <= 0;
}

export async function findLastSuccessfulImport(
  executor: QueryExecutor = pool,
): Promise<MdbSeasonInfo | null> {
  // id jako drugi klucz sortowania — imported_at ma dokładność do sekundy
  const [rows] = await executor.execute<ImportedStateRow[]>(
    `SELECT season, season_day AS seasonDay
     FROM mdb_imports
     WHERE status = 'success'
     ORDER BY imported_at DESC, id DESC
     LIMIT 1`,
  );
  const row = rows[0];
  return row ? { season: row.season, seasonDay: row.seasonDay } : null;
}

/** @returns id dodanego wiersza */
export async function insertImport(
  record: MdbImportRecord,
  executor: QueryExecutor = pool,
): Promise<number> {
  // Czasy ustawia baza, więc kolejność nie zależy od zegara Node.
  // Nieudany import (błąd walidacji) kończy się w chwili zapisu, trwający nie ma końca
  const [result] = await executor.execute<ResultSetHeader>(
    `INSERT INTO mdb_imports
       (extraction_id, season, season_day, last_played_day, status, imported_by,
        source_filename, csv_exported, error_code, error_message, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, IF(?, CURRENT_TIMESTAMP, NULL))`,
    [
      record.extractionId,
      record.season,
      record.seasonDay,
      record.lastPlayedDay,
      record.status,
      record.importedBy,
      record.sourceFilename,
      record.csvExported,
      record.errorCode,
      record.errorMessage?.slice(0, ERROR_MESSAGE_LIMIT) ?? null,
      record.status === 'failed',
    ],
  );
  return result.insertId;
}

/**
 * Wiersz 'running' razem z wierszami postępu, w jednej transakcji — inaczej błąd w połowie
 * zostawiłby 'running', za którym nie stoi żadna praca w tle.
 */
export async function createRunningImport(
  connection: PoolConnection,
  record: MdbImportRecord,
): Promise<number> {
  await connection.beginTransaction();
  try {
    const importId = await insertImport(record, connection);
    await connection.execute(
      `INSERT INTO mdb_import_tables (import_id, table_name)
       VALUES ${MDB_IMPORT_TABLES.map(() => '(?, ?)').join(', ')}`,
      MDB_IMPORT_TABLES.flatMap(table => [importId, table]),
    );
    await connection.commit();
    return importId;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

// Celowo przez pulę, czyli OSOBNE połączenie z autocommit: zapis w transakcji importu
// byłby niewidoczny aż do commitu. Błąd postępu nie może przerwać samego importu
export async function reportTableProgress(
  importId: number,
  table: MdbImportTableName,
  status: MdbImportTableStatus,
  rowsWritten = 0,
  rowsDeleted = 0,
): Promise<void> {
  try {
    await pool.execute(
      `UPDATE mdb_import_tables SET status = ?, rows_written = ?, rows_deleted = ?
       WHERE import_id = ? AND table_name = ?`,
      [status, rowsWritten, rowsDeleted, importId, table],
    );
  } catch (error) {
    console.error(`Nie udało się zapisać postępu importu ${importId} (${table}):`, error);
  }
}

// Musi być ostatnią instrukcją transakcji: blokuje wiersz w mdb_imports, a zapis postępu
// (klucz obcy na ten wiersz) z innego połączenia mógłby wtedy czekać w nieskończoność
export async function markImportSuccess(
  connection: PoolConnection,
  importId: number,
  teamsCount: number,
  gamesCount: number,
): Promise<void> {
  // imported_at = moment, w którym dane trafiają do bazy (jak przed etapem 1)
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE mdb_imports
     SET status = 'success', imported_at = CURRENT_TIMESTAMP, teams_count = ?, games_count = ?
     WHERE id = ? AND status = 'running'`,
    [teamsCount, gamesCount, importId],
  );
  // Ktoś uznał import za przerwany (np. połączenie z blokadą padło) — nie zapisujemy danych
  if (result.affectedRows !== 1) {
    throw new Error(`Import ${importId} nie ma już statusu running.`);
  }
}

export async function markImportFailed(
  importId: number,
  errorCode: MdbImportErrorCode,
  errorMessage: string,
): Promise<void> {
  await pool.execute(
    `UPDATE mdb_imports
     SET status = 'failed', error_code = ?, error_message = ?, finished_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'running'`,
    [errorCode, errorMessage.slice(0, ERROR_MESSAGE_LIMIT), importId],
  );
}

// Koniec pracy po udanym imporcie (backup już zrobiony albo nieudany)
export async function finishImport(
  importId: number,
  backupDirectory: string | null,
  warnings: string[],
): Promise<void> {
  await pool.execute(
    `UPDATE mdb_imports
     SET backup_directory = ?, warnings = ?, finished_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [backupDirectory, warnings.length ? JSON.stringify(warnings) : null, importId],
  );
}

// Dla nowego POST, który SAM trzyma już blokadę: każdy wiersz 'running' jest osierocony
export async function markOrphanedImports(connection: PoolConnection): Promise<void> {
  await connection.execute(
    `UPDATE mdb_imports SET status = 'interrupted', finished_at = CURRENT_TIMESTAMP
     WHERE status = 'running'`,
  );
}

/**
 * Dla odczytu statusu. Zwraca, czy blokada jest zajęta.
 * Wiersze ruszamy tylko przy wolnej blokadzie — UPDATE w trakcie importu mógłby wejść
 * z jego transakcją w deadlock.
 */
async function reconcileInterrupted(): Promise<boolean> {
  const locked = await isImportLockHeld();
  if (!locked) {
    // Warunek IS_USED_LOCK powtórzony w UPDATE: import mógł ruszyć przed chwilą
    await pool.execute(
      `UPDATE mdb_imports SET status = 'interrupted', finished_at = CURRENT_TIMESTAMP
       WHERE status = 'running' AND IS_USED_LOCK(${IMPORT_LOCK_NAME_SQL}) IS NULL`,
    );
  }
  return locked;
}

export async function findRunningImportId(): Promise<number | null> {
  const [rows] = await pool.execute<IdRow[]>(
    `SELECT id FROM mdb_imports WHERE status = 'running' ORDER BY id DESC LIMIT 1`,
  );
  return rows[0]?.id ?? null;
}

// mysql2 zwraca kolumny JSON już sparsowane, ale nie polegamy na tym
function parseWarnings(value: string | string[] | null): string[] {
  if (value === null) {
    return [];
  }
  return typeof value === 'string' ? (JSON.parse(value) as string[]) : value;
}

async function readImport(importId: number, locked: boolean): Promise<MdbImportDetails | null> {
  const [rows] = await pool.execute<ImportRow[]>(
    `SELECT id, extraction_id AS extractionId, status, season, season_day AS seasonDay,
            last_played_day AS lastPlayedDay, file_stage AS fileStage, warnings,
            error_code AS errorCode, error_message AS errorMessage,
            backup_directory AS backupDirectory, started_at AS startedAt,
            finished_at AS finishedAt
     FROM mdb_imports
     WHERE id = ?`,
    [importId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }

  const [tables] = await pool.execute<ImportTableRow[]>(
    `SELECT table_name AS name, status, rows_written AS rowsWritten, rows_deleted AS rowsDeleted
     FROM mdb_import_tables
     WHERE import_id = ?`,
    [importId],
  );
  const order: readonly string[] = MDB_IMPORT_TABLES;

  return {
    ...row,
    // Wolna blokada też oznacza koniec: proces mógł zginąć po commit, a przed finished_at
    finished: row.status !== 'running' && (row.finishedAt !== null || !locked),
    warnings: parseWarnings(row.warnings),
    tables: [...tables].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)),
  };
}

export async function getImportDetails(importId: number): Promise<MdbImportDetails | null> {
  // Kolejność ma znaczenie: najpierw stan blokady, potem wiersz. Odwrotnie moglibyśmy
  // zwrócić finished=true ze starymi danymi sprzed końca backupu
  const locked = await reconcileInterrupted();
  return readImport(importId, locked);
}

// Najnowszy import, ale tylko gdy jest o czym mówić: trwa albo został przerwany
export async function getCurrentImport(): Promise<MdbImportDetails | null> {
  const locked = await reconcileInterrupted();
  const [rows] = await pool.execute<(IdRow & { status: MdbImportStatus })[]>(
    `SELECT id, status FROM mdb_imports ORDER BY id DESC LIMIT 1`,
  );
  const latest = rows[0];
  if (!latest || (latest.status !== 'running' && latest.status !== 'interrupted')) {
    return null;
  }
  return readImport(latest.id, locked);
}
