// Kontrakty asynchronicznego importu MDB — odpowiadają typom we frontendzie (mdb.model.ts)

export type MdbImportStatus = 'running' | 'success' | 'failed' | 'interrupted';

export type MdbImportTableStatus = 'pending' | 'writing' | 'done';

// Po odpowiedzi 202 kod HTTP nie powie już, czy zawinił plik, czy baza — robi to errorCode
export type MdbImportErrorCode = 'MDB_INVALID_DATA' | 'MDB_IMPORT_FAILED';

// Kolejność jest też kolejnością zapisu i wyświetlania postępu
export const MDB_IMPORT_TABLES = ['mdb_teams', 'mdb_schedule', 'mdb_exhibition_schedule'] as const;

export type MdbImportTableName = (typeof MDB_IMPORT_TABLES)[number];

export interface MdbImportTableProgress {
  name: string;
  status: MdbImportTableStatus;
  rowsWritten: number;
  rowsDeleted: number;
}

export interface MdbImportDetails {
  id: number;
  extractionId: string;
  status: MdbImportStatus;
  // false także przy 'success', dopóki trwa backup — dopiero true oznacza koniec pracy
  finished: boolean;
  season: number | null;
  seasonDay: number | null;
  lastPlayedDay: number | null;
  fileStage: string | null;
  tables: MdbImportTableProgress[];
  warnings: string[];
  errorCode: MdbImportErrorCode | null;
  errorMessage: string | null;
  backupDirectory: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}
