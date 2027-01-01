import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import pool from '../config/db';
import type { MdbSeasonInfo } from './mdbData';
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
  status: 'success' | 'failed';
  importedBy: number | null;
  teamsCount: number | null;
  gamesCount: number | null;
  sourceFilename: string | null;
  csvExported: boolean;
  errorMessage: string | null;
}

interface ImportedStateRow extends RowDataPacket {
  season: number;
  seasonDay: number;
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
  // imported_at nie podajemy — ustawia go baza, więc kolejność nie zależy od zegara Node
  const [result] = await executor.execute<ResultSetHeader>(
    `INSERT INTO mdb_imports
       (extraction_id, season, season_day, status, imported_by,
        teams_count, games_count, source_filename, csv_exported, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      record.extractionId,
      record.season,
      record.seasonDay,
      record.status,
      record.importedBy,
      record.teamsCount,
      record.gamesCount,
      record.sourceFilename,
      record.csvExported,
      record.errorMessage?.slice(0, ERROR_MESSAGE_LIMIT) ?? null,
    ],
  );
  return result.insertId;
}

// Backup powstaje po commit, dlatego jego ścieżkę dopisujemy osobno
export async function setBackupDirectory(
  importId: number,
  backupDirectory: string,
  executor: QueryExecutor = pool,
): Promise<void> {
  await executor.execute('UPDATE mdb_imports SET backup_directory = ? WHERE id = ?', [
    backupDirectory,
    importId,
  ]);
}
