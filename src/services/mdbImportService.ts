import fs from 'fs/promises';
import path from 'path';
import type { ResultSetHeader } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import pool from '../config/db';
import {
  isRecord,
  isUnsignedSmallInt,
  MdbInvalidDataError,
  readSeasonInfo,
  type MdbSeasonInfo,
} from './mdbData';
import {
  backupExtraction,
  EXTRACTION_JSON_FILENAME,
  readExtractionMeta,
  type ExtractionMeta,
} from './mdbExtractionService';
import { devImportDelay } from './mdbDevDelay';
import {
  createRunningImport,
  findLastSuccessfulImport,
  findRunningImportId,
  finishImport,
  insertImport,
  markImportFailed,
  markImportSuccess,
  markOrphanedImports,
  reportTableProgress,
  requiresOverwriteConfirmation,
  type MdbImportRecord,
} from './mdbImportHistoryService';
import { releaseImportLock, tryAcquireImportLock } from './mdbImportLock';
import type { MdbImportErrorCode } from '../types/mdbImport';

// Whitelisty kolumn z MDB, które importujemy (Team → mdb_teams, Schedule → tabele terminarzy).
// Nazwy kolumn wstawiamy do SQL przez interpolację (placeholdery `?` działają tylko dla wartości),
// więc muszą pochodzić z kodu, a nie z JSON-a — inaczej byłby to SQL injection przez nazwę kolumny.
const TEAM_COLUMNS = [
  'TeamRating',
  'Championships',
  'Playoffs',
  'TotalSalary',
  'NumPlayers',
  'ActivePlayers',
  'OldWinRating',
  'WinRating',
  'Streak',
  'HomeWins',
  'HomeLosses',
  'RoadWins',
  'RoadLosses',
  'Win%',
  'TotalWins',
  'TotalLosses',
  'PlayoffWins',
  'PlayoffLosses',
  'FinalsAppearances',
  'Points',
  'PointsAllowed',
  'Steals',
  'StealsAllowed',
  'Rebounds',
  'ReboundsAllowed',
  'Assists',
  'AssistsAllowed',
  'Blocks',
  'BlocksAllowed',
  'Turnovers',
  'TurnoversAllowed',
  'FGA',
  'FG',
  'FGAallowed',
  'FGallowed',
  '3PA',
  '3P',
  '3PAallowed',
  '3Pallowed',
  'FT',
  'FTA',
  'FTAllowed',
  'FTAallowed',
  'LastPlayoffYear',
  'DraftRank',
  'Cs',
  'PFs',
  'SFs',
  'SGs',
  'PGs',
  'KeyPlayer1',
  'KeyPlayer2',
  'KeyPlayer3',
  'Pace',
  'Press',
  'Trap',
  'Offense',
  'CutSalary',
  'CutSalary2',
  'CutSalary3',
  'CutSalary4',
  'CutSalary5',
  'CutSalary6',
  'CutSalary7',
  'CutSalary8',
  'UsedMidException',
  'UsedLowException',
  'pbp',
  'CoachTeam',
  'DraftFocus',
  'GB',
  'ConfGB',
  'DivRank',
  'ConfRank',
  'City',
  'Name',
  'Conference',
  'Division',
  'Owner',
  'C1',
  'C2',
  'C3',
  'PF1',
  'PF2',
  'PF3',
  'SF1',
  'SF2',
  'SF3',
  'SG1',
  'SG2',
  'SG3',
  'PG1',
  'PG2',
  'PG3',
] as const;

// Day, Home, Away nie ma na liście — Day jest częścią klucza, a Home/Away trafiają do klucza
// ligi jako home_team_id / away_team_id lub do tabeli pokazowej jako nazwy uczestników.
const SCHEDULE_COLUMNS = [
  'HomeScore',
  'AwayScore',
  'BoxName',
  'PlayerOfGameID',
  'PlayerOfGame',
  'HomePointsID',
  'HomePoints',
  'HomeRebID',
  'HomeRebs',
  'HomeAssistID',
  'HomeAssists',
  'AwayPointsID',
  'AwayPoints',
  'AwayRebID',
  'AwayRebs',
  'AwayAssistID',
  'AwayAssists',
  'HomeQ1',
  'HomeQ2',
  'HomeQ3',
  'HomeQ4',
  'HomeOT',
  'AwayQ1',
  'AwayQ2',
  'AwayQ3',
  'AwayQ4',
  'AwayOT',
] as const;

type ExhibitionEventType = 'all_star';

function getMatchupKey(home: string, away: string): string {
  return JSON.stringify([home.trim().toLowerCase(), away.trim().toLowerCase()].sort());
}

// Jawna lista par All-Star; inne nazwy spoza Team nadal przerywają import.
const EXHIBITION_EVENT_BY_MATCHUP = new Map<string, ExhibitionEventType>([
  [getMatchupKey('Rookies', 'Sophomores'), 'all_star'],
  [getMatchupKey('East', 'West'), 'all_star'],
]);

function getExhibitionEventType(home: unknown, away: unknown): ExhibitionEventType | undefined {
  if (typeof home !== 'string' || typeof away !== 'string') {
    return undefined;
  }

  return EXHIBITION_EVENT_BY_MATCHUP.get(getMatchupKey(home, away));
}

type SqlValue = string | number | boolean | null;

interface MdbImportOptions {
  userId: number | null;
  // true = użytkownik potwierdził nadpisanie danych plikiem, który nie jest nowszy
  confirmOverwrite: boolean;
}

export interface MdbImportStarted extends MdbSeasonInfo {
  importId: number;
  extractionId: string;
}

// Dane przygotowane i zwalidowane przed odpowiedzią 202, zapisywane już w tle
interface ImportJob {
  importId: number;
  dbDirectory: string;
  extractionId: string;
  teamRows: SqlValue[][];
  leagueRows: SqlValue[][];
  exhibitionRows: SqlValue[][];
}

export class MdbExtractionNotFoundError extends Error {}

export class MdbImportInProgressError extends Error {
  // null: inny import trzyma blokadę, ale jeszcze waliduje plik i nie ma wiersza
  constructor(readonly importId: number | null) {
    super('Trwa już inny import. Spróbuj za chwilę.');
  }
}

export class MdbImportConfirmationRequiredError extends Error {
  constructor(
    readonly file: MdbSeasonInfo,
    readonly lastImport: MdbSeasonInfo,
  ) {
    super(
      `Plik (sezon ${file.season}, dzień ${file.seasonDay}) nie jest nowszy niż ostatni import ` +
        `(sezon ${lastImport.season}, dzień ${lastImport.seasonDay}). Potwierdź nadpisanie danych.`,
    );
  }
}

// Kody MySQL oznaczające "wartość z pliku nie pasuje do kolumny": NULL w NOT NULL,
// poza zakresem, obcięta, zły format, za długa. Pozostałe błędy to awaria bazy (500)
const MYSQL_DATA_ERRNOS = new Set([1048, 1264, 1265, 1292, 1366, 1406]);

function isDatabaseValue(value: unknown): value is SqlValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

// Wyciąga z rekordu wartości kolumn z whitelisty — brak kolumny albo zły typ przerywa import
function pickColumns(
  record: Record<string, unknown>,
  columns: readonly string[],
  label: string,
): SqlValue[] {
  return columns.map(column => {
    const value = record[column];
    if (!Object.prototype.hasOwnProperty.call(record, column) || !isDatabaseValue(value)) {
      throw new MdbInvalidDataError(
        `${label} ma brakującą lub nieprawidłową wartość w polu ${column}.`,
      );
    }
    return value;
  });
}

// Czyta surowy JSON eksportu i metadane. Parsowanie jest osobno (parseExtraction), żeby
// uszkodzony plik trafił do historii jako nieudany import, a brak eksportu (404) — nie
async function readExtractionFiles(
  dbDirectory: string,
  extractionId: string,
): Promise<{ fileContent: string; meta: ExtractionMeta }> {
  // extractionId jest zwalidowany w route jako UUID, więc nie zawiera "../" — bezpieczny w ścieżce
  const jsonPath = path.join(dbDirectory, 'extracted', extractionId, EXTRACTION_JSON_FILENAME);

  try {
    return {
      fileContent: await fs.readFile(jsonPath, 'utf8'),
      meta: await readExtractionMeta(dbDirectory, extractionId),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new MdbExtractionNotFoundError(
        `Nie znaleziono eksportu MDB o identyfikatorze ${extractionId}.`,
      );
    }
    throw error;
  }
}

function parseExtraction(fileContent: string): Record<string, unknown> {
  let data: unknown;
  try {
    data = JSON.parse(fileContent);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'nieznany błąd';
    throw new MdbInvalidDataError(`Nie udało się odczytać JSON eksportu MDB: ${message}`);
  }

  if (!isRecord(data)) {
    throw new MdbInvalidDataError('JSON eksportu MDB ma nieprawidłowy format.');
  }

  return data;
}

// Ostatni rozegrany mecz ligowy: BoxName <> 'N/A' (ta sama reguła co w standingsService)
function findLastPlayedDay(schedule: unknown): number | null {
  if (!Array.isArray(schedule)) {
    return null;
  }

  return schedule.reduce<number | null>((lastDay, game) => {
    if (!isRecord(game) || !isUnsignedSmallInt(game.Day)) {
      return lastDay;
    }
    if (getExhibitionEventType(game.Home, game.Away) !== undefined) {
      return lastDay;
    }
    const played = typeof game.BoxName === 'string' && game.BoxName !== 'N/A';
    return played && (lastDay === null || game.Day > lastDay) ? game.Day : lastDay;
  }, null);
}

// Wiersze do mdb_teams + mapa nazwa → ID (Schedule zapisuje drużyny nazwą, np. "Timberwolves")
function buildTeamRows(
  teams: unknown,
  season: number,
): { rows: SqlValue[][]; teamIdByName: Map<string, number> } {
  if (!Array.isArray(teams) || teams.length === 0) {
    throw new MdbInvalidDataError('JSON musi zawierać co najmniej jeden rekord Team.');
  }

  const teamIdByName = new Map<string, number>();
  const ids = new Set<number>();
  const rows = teams.map((team, index) => {
    const label = `Rekord Team o indeksie ${index}`;
    if (!isRecord(team) || !isUnsignedSmallInt(team.ID)) {
      throw new MdbInvalidDataError(`${label} nie zawiera prawidłowego ID.`);
    }
    // Bez tej kontroli ON DUPLICATE KEY po cichu nadpisałby jedną drużynę drugą
    if (ids.has(team.ID)) {
      throw new MdbInvalidDataError(`W JSON powtórzono Team.ID=${team.ID}. Import przerwany.`);
    }
    ids.add(team.ID);

    // Nazwa musi być unikalna, inaczej mecze z Schedule trafiłyby do złej drużyny
    if (typeof team.Name !== 'string' || teamIdByName.has(team.Name)) {
      throw new MdbInvalidDataError(`${label} ma pustą lub powtórzoną nazwę (Name).`);
    }
    teamIdByName.set(team.Name, team.ID);

    return [season, team.ID, ...pickColumns(team, TEAM_COLUMNS, label)];
  });

  return { rows, teamIdByName };
}

function buildScheduleRows(
  schedule: unknown,
  season: number,
  teamIdByName: Map<string, number>,
): { leagueRows: SqlValue[][]; exhibitionRows: SqlValue[][] } {
  // Pusta lista jest OK (np. przed wygenerowaniem terminarza) — brak tabeli już nie
  if (!Array.isArray(schedule)) {
    throw new MdbInvalidDataError('JSON musi zawierać tabelę Schedule.');
  }

  const leagueRows: SqlValue[][] = [];
  const exhibitionRows: SqlValue[][] = [];

  schedule.forEach((game, index) => {
    const label = `Rekord Schedule o indeksie ${index}`;
    if (!isRecord(game) || !isUnsignedSmallInt(game.Day)) {
      throw new MdbInvalidDataError(`${label} nie zawiera prawidłowego pola Day.`);
    }

    const scheduleValues = pickColumns(game, SCHEDULE_COLUMNS, label);
    if (typeof game.Home === 'string' && typeof game.Away === 'string') {
      const eventType = getExhibitionEventType(game.Home, game.Away);
      if (eventType !== undefined) {
        exhibitionRows.push([season, game.Day, eventType, game.Home, game.Away, ...scheduleValues]);
        return;
      }
    }

    const homeId = typeof game.Home === 'string' ? teamIdByName.get(game.Home) : undefined;
    const awayId = typeof game.Away === 'string' ? teamIdByName.get(game.Away) : undefined;
    if (homeId === undefined || awayId === undefined) {
      throw new MdbInvalidDataError(
        `${label} ma drużynę spoza tabeli Team (Home="${game.Home}", Away="${game.Away}").`,
      );
    }

    leagueRows.push([season, game.Day, homeId, awayId, ...scheduleValues]);
  });

  return { leagueRows, exhibitionRows };
}

// Wspólny upsert: klucz (keyColumns) identyfikuje wiersz, pozostałe kolumny są aktualizowane.
// table i nazwy kolumn pochodzą wyłącznie ze stałych w tym pliku (whitelist).
async function upsertRows(
  connection: PoolConnection,
  table: 'mdb_teams' | 'mdb_schedule' | 'mdb_exhibition_schedule',
  keyColumns: readonly string[],
  valueColumns: readonly string[],
  rows: SqlValue[][],
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const columns = [...keyColumns, ...valueColumns];
  const quotedColumns = columns.map(column => `\`${column}\``).join(', ');
  const rowPlaceholders = `(${columns.map(() => '?').join(', ')})`;
  // "incoming" to alias wiersza, który próbujemy wstawić (MySQL ≥ 8.0.19) — zastępuje
  // przestarzałe VALUES(kolumna). Nie działa na MariaDB.
  const updates = valueColumns.map(column => `\`${column}\` = incoming.\`${column}\``).join(', ');

  // Jedno zapytanie na tabelę: Schedule to ~1189 wierszy × 31 kolumn ≈ 37 tys. placeholderów,
  // poniżej limitu MySQL (65 535)
  try {
    await connection.execute(
      `INSERT INTO \`${table}\` (${quotedColumns})
       VALUES ${rows.map(() => rowPlaceholders).join(', ')} AS incoming
       ON DUPLICATE KEY UPDATE ${updates}`,
      rows.flat(),
    );
  } catch (error) {
    // Mapujemy tylko błędy z zapisu danych z pliku — ten sam kod przy zapisie historii
    // oznaczałby błąd po naszej stronie, nie w pliku
    const { errno, message } = error as { errno?: number; message?: string };
    if (errno !== undefined && MYSQL_DATA_ERRNOS.has(errno)) {
      throw new MdbInvalidDataError(`Nieprawidłowe dane dla tabeli ${table}: ${message}`);
    }
    throw error;
  }
}

// Wiersz "failed" dla błędu sprzed 202. Nie przykrywa pierwotnego błędu
async function recordFailedImport(record: MdbImportRecord): Promise<void> {
  try {
    await insertImport(record);
  } catch (error) {
    // np. gdy baza jest niedostępna
    console.error('Nie udało się zapisać nieudanego importu w mdb_imports:', error);
  }
}

function describeError(error: unknown): { errorCode: MdbImportErrorCode; errorMessage: string } {
  return {
    errorCode: error instanceof MdbInvalidDataError ? 'MDB_INVALID_DATA' : 'MDB_IMPORT_FAILED',
    errorMessage: error instanceof Error ? error.message : 'Nieznany błąd importu.',
  };
}

// Zapis danych w jednej transakcji — razem ze statusem "success", więc historia nie może
// się rozjechać z bazą
async function writeData(connection: PoolConnection, job: ImportJob): Promise<void> {
  const { importId, teamRows, leagueRows, exhibitionRows } = job;
  // Sezon jest pierwszą wartością każdego wiersza, a Team ma ich co najmniej jeden
  const season = teamRows[0][0];

  await reportTableProgress(importId, 'mdb_teams', 'writing');
  await upsertRows(connection, 'mdb_teams', ['season', 'team_id'], TEAM_COLUMNS, teamRows);
  await reportTableProgress(importId, 'mdb_teams', 'done', teamRows.length);

  await devImportDelay();

  await reportTableProgress(importId, 'mdb_schedule', 'writing');
  await upsertRows(
    connection,
    'mdb_schedule',
    ['season', 'Day', 'home_team_id', 'away_team_id'],
    SCHEDULE_COLUMNS,
    leagueRows,
  );
  await reportTableProgress(importId, 'mdb_schedule', 'done', leagueRows.length);

  await reportTableProgress(importId, 'mdb_exhibition_schedule', 'writing');
  // Schedule jest pełnym snapshotem sezonu: usuń wystawowe mecze, których nie ma
  // w tym eksporcie (np. przy imporcie stanu sprzed All-Star Weekend).
  const [deleted] = await connection.execute<ResultSetHeader>(
    'DELETE FROM mdb_exhibition_schedule WHERE season = ?',
    [season],
  );
  await upsertRows(
    connection,
    'mdb_exhibition_schedule',
    ['season', 'Day', 'event_type', 'home_name', 'away_name'],
    SCHEDULE_COLUMNS,
    exhibitionRows,
  );
  await reportTableProgress(
    importId,
    'mdb_exhibition_schedule',
    'done',
    exhibitionRows.length,
    deleted.affectedRows,
  );
}

// Backup po udanym imporcie — jego błąd nie cofa importu (dane są już w bazie)
async function backupAndFinish({ importId, dbDirectory, extractionId }: ImportJob): Promise<void> {
  let backupDirectory: string | null = null;
  const warnings: string[] = [];
  try {
    backupDirectory = await backupExtraction(dbDirectory, extractionId);
  } catch (error) {
    console.error('Błąd backupu eksportu MDB:', error);
    warnings.push('Nie udało się zrobić kopii zapasowej eksportu.');
  }

  try {
    await finishImport(importId, backupDirectory, warnings);
  } catch (error) {
    console.error('Nie udało się zapisać zakończenia importu w mdb_imports:', error);
  }
}

// Praca po odpowiedzi 202. Przejmuje połączenie z blokadą i sama je zwalnia.
// Nie rzuca błędów: nikt już na nią nie czeka, więc wynik trafia do mdb_imports
async function runImport(connection: PoolConnection, job: ImportJob): Promise<void> {
  let connectionBroken = false;
  try {
    try {
      await connection.beginTransaction();
      await writeData(connection, job);
      await markImportSuccess(connection, job.importId, job.teamRows.length, job.leagueRows.length);
      await connection.commit();
    } catch (error) {
      console.error(`Błąd importu MDB (id ${job.importId}):`, error);
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Nie udało się wycofać transakcji importu:', rollbackError);
        // Zamknięcie połączenia wycofuje transakcję i zwalnia blokadę
        connectionBroken = true;
        connection.destroy();
      }
      const { errorCode, errorMessage } = describeError(error);
      // Przez pulę, bo połączenie z blokadą mogło właśnie paść. Gdy i to się nie uda,
      // wiersz zostanie "running" i przy najbliższym odczycie stanie się "interrupted"
      await markImportFailed(job.importId, errorCode, errorMessage);
      return;
    }

    await backupAndFinish(job);
  } catch (error) {
    console.error(`Nie udało się zakończyć importu MDB (id ${job.importId}):`, error);
  } finally {
    if (!connectionBroken) {
      await releaseImportLock(connection);
    }
  }
}

// Wszystko, co może skończyć się 404, 409 albo 422; wywoływane przy trzymanej blokadzie
async function prepareImport(
  connection: PoolConnection,
  dbDirectory: string,
  extractionId: string,
  { userId, confirmOverwrite }: MdbImportOptions,
): Promise<{ job: ImportJob; seasonInfo: MdbSeasonInfo }> {
  // Trzymamy blokadę, więc żaden inny "running" nie może naprawdę trwać
  await markOrphanedImports(connection);

  // Brak eksportu (404) to nie próba importu — nie trafia do historii
  const { fileContent, meta } = await readExtractionFiles(dbDirectory, extractionId);

  const record: MdbImportRecord = {
    extractionId,
    season: null,
    seasonDay: null,
    lastPlayedDay: null,
    status: 'running',
    importedBy: userId,
    sourceFilename: meta.sourceFile,
    csvExported: meta.csvExported === true,
    errorCode: null,
    errorMessage: null,
  };

  try {
    const data = parseExtraction(fileContent);
    const seasonInfo = readSeasonInfo(data);
    record.season = seasonInfo.season;
    record.seasonDay = seasonInfo.seasonDay;

    // Cały JSON walidujemy przed rozpoczęciem transakcji
    const { rows: teamRows, teamIdByName } = buildTeamRows(data.Team, seasonInfo.season);
    const { leagueRows, exhibitionRows } = buildScheduleRows(
      data.Schedule,
      seasonInfo.season,
      teamIdByName,
    );
    record.lastPlayedDay = findLastPlayedDay(data.Schedule);

    // Sprawdzane pod blokadą: nikt nie zaimportuje nic między tym odczytem a zapisem
    const lastImport = await findLastSuccessfulImport(connection);
    if (
      !confirmOverwrite &&
      lastImport !== null &&
      requiresOverwriteConfirmation(seasonInfo, lastImport)
    ) {
      throw new MdbImportConfirmationRequiredError(seasonInfo, lastImport);
    }

    const importId = await createRunningImport(connection, record);
    return {
      job: { importId, dbDirectory, extractionId, teamRows, leagueRows, exhibitionRows },
      seasonInfo,
    };
  } catch (error) {
    // Prośba o potwierdzenie to nie nieudany import — nic jeszcze nie próbowaliśmy zapisać
    if (!(error instanceof MdbImportConfirmationRequiredError)) {
      await recordFailedImport({ ...record, status: 'failed', ...describeError(error) });
    }
    throw error;
  }
}

/**
 * Sprawdza eksport MDB i uruchamia w tle import Team (→ mdb_teams) i Schedule (mecze ligowe →
 * mdb_schedule, All-Star → mdb_exhibition_schedule). Postęp i wynik są w mdb_imports
 * i mdb_import_tables. Upsert po kluczach naturalnych — ponowny import nie tworzy duplikatów.
 * Jednocześnie może trwać tylko jeden import (GET_LOCK).
 * @param dbDirectory Katalog DB_DIR (eksporty są w podkatalogu extracted/)
 * @param extractionId UUID zwrócony przez POST /mdb/extract
 */
export async function startMdbImport(
  dbDirectory: string,
  extractionId: string,
  options: MdbImportOptions,
): Promise<MdbImportStarted> {
  // Blokada należy do połączenia, dlatego blokada i transakcja używają tego samego
  const connection = await pool.getConnection();
  let locked = false;
  // true = połączenie przejęła praca w tle i to ona zwolni blokadę
  let handedOff = false;
  try {
    locked = await tryAcquireImportLock(connection);
    if (!locked) {
      throw new MdbImportInProgressError(await findRunningImportId());
    }

    const { job, seasonInfo } = await prepareImport(
      connection,
      dbDirectory,
      extractionId,
      options,
    );

    handedOff = true;
    // Bez await — odpowiedź ma wyjść od razu. catch to ostatnia siatka na wypadek,
    // gdyby coś wymknęło się obsłudze błędów w runImport
    void runImport(connection, job).catch(error =>
      console.error('Nieobsłużony błąd importu MDB w tle:', error),
    );

    return { importId: job.importId, extractionId, ...seasonInfo };
  } finally {
    if (!handedOff) {
      if (locked) {
        await releaseImportLock(connection);
      } else {
        connection.release();
      }
    }
  }
}
