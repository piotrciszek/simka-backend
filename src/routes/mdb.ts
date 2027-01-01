import { Router, Response } from 'express';
import path from 'path';
import { AuthRequest, authenticate, requireRole } from '../middleware/auth';
import { extractMdb, MdbSourceNotFoundError } from '../services/mdbExtractionService';
import { MdbInvalidDataError } from '../services/mdbData';
import {
  findLastSuccessfulImport,
  requiresOverwriteConfirmation,
} from '../services/mdbImportHistoryService';
import {
  importMdb,
  MdbExtractionNotFoundError,
  MdbImportConfirmationRequiredError,
  MdbImportInProgressError,
} from '../services/mdbImportService';

const router = Router();
const DEFAULT_FILENAME = 'simbasket.mdb';
const DB_DIR = path.resolve(process.env.DB_DIR || path.join(process.cwd(), 'uploads', 'db'));
// Tylko znaki 0-9a-f i "-" — dzięki temu extractionId jest bezpieczny jako nazwa katalogu
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(authenticate);

/**
 * @swagger
 * /mdb/extract:
 *   post:
 *     summary: Eksportuje wszystkie tabele pliku MDB do JSON i opcjonalnie CSV
 *     tags: [MDB]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               filename:
 *                 type: string
 *                 default: simbasket.mdb
 *                 example: simbasket.mdb
 *               includeCsv:
 *                 type: boolean
 *                 default: false
 *                 example: false
 *               confirmDifferentFilename:
 *                 type: boolean
 *                 default: false
 *                 example: false
 *     responses:
 *       200:
 *         description: >
 *           Eksport został utworzony. Zwraca m.in. extractionId, season, seasonDay,
 *           lastImport (sezon i dzień ostatniego udanego importu albo null)
 *           i requiresConfirmation (plik nie jest nowszy niż ostatni import)
 *       400:
 *         description: Nieprawidłowy parametr
 *       409:
 *         description: Wymagane potwierdzenie nazwy pliku innej niż simbasket.mdb
 *       404:
 *         description: Nie znaleziono pliku MDB
 *       422:
 *         description: Błędne dane w pliku (MDB_INVALID_DATA)
 */
router.post(
  '/extract',
  requireRole('admin', 'komisz'),
  async (req: AuthRequest, res: Response): Promise<void> => {
    const filename =
      typeof req.body?.filename === 'string' && req.body.filename.trim()
        ? req.body.filename.trim()
        : DEFAULT_FILENAME;

    // basename === filename → brak separatorów ścieżki; jedyne "niebezpieczne" nazwy bez
    // separatora to "." i "..", a te odpadają na wymaganiu końcówki .mdb
    if (filename !== path.basename(filename) || !filename.toLowerCase().endsWith('.mdb')) {
      res.status(400).json({ message: 'Podaj poprawną nazwę pliku MDB bez ścieżki.' });
      return;
    }

    // Celowe ostrzeżenie dla UI: plik o innej nazwie niż oczekiwana to częsta pomyłka
    // (np. stary save). Frontend po kodzie MDB_FILENAME_CONFIRMATION_REQUIRED pokazuje
    // dialog i ponawia żądanie z confirmDifferentFilename: true
    const confirmDifferentFilename = req.body?.confirmDifferentFilename === true;
    if (filename !== DEFAULT_FILENAME && !confirmDifferentFilename) {
      res.status(409).json({
        code: 'MDB_FILENAME_CONFIRMATION_REQUIRED',
        message: `Plik ma nazwę "${filename}", a oczekiwana nazwa to "${DEFAULT_FILENAME}". Potwierdź kontynuację.`,
        filename,
        expectedFilename: DEFAULT_FILENAME,
      });
      return;
    }

    if (req.body?.includeCsv !== undefined && typeof req.body.includeCsv !== 'boolean') {
      res.status(400).json({ message: 'Pole includeCsv musi mieć wartość true albo false.' });
      return;
    }

    // CSV generujemy tylko na wyraźne żądanie (includeCsv: true) — domyślnie sam JSON
    const includeCsv = req.body?.includeCsv === true;

    try {
      const result = await extractMdb(DB_DIR, filename, includeCsv);
      // Podpowiedź dla UI, czy pokazać dialog. Właściwą kontrolę robi i tak /import
      const lastImport = await findLastSuccessfulImport();
      res.json({
        message: `MDB wyeksportowano do JSON ${includeCsv ? 'i plików CSV' : 'bez plików CSV'}. Dane nie zostały jeszcze zapisane do bazy SQL.`,
        ...result,
        lastImport,
        requiresConfirmation: requiresOverwriteConfirmation(result, lastImport),
      });
    } catch (error) {
      console.error('Błąd eksportu pliku MDB:', error);
      const status = error instanceof MdbSourceNotFoundError ? 404 : 500;
      const reason = error instanceof Error ? error.message : 'nieznany błąd';
      if (error instanceof MdbInvalidDataError) {
        res.status(422).json({ code: 'MDB_INVALID_DATA', message: error.message });
        return;
      }
      // Prefiks dodajemy tutaj, nie w serwisie — serwis rzuca oryginalny błąd (pełny stack trace
      // w logach), a UI dostaje czytelny komunikat, że padł właśnie eksport
      res.status(status).json({ message: `Nie udało się wyeksportować MDB: ${reason}` });
    }
  },
);

/**
 * @swagger
 * /mdb/import:
 *   post:
 *     summary: Importuje Team oraz mecze ligowe i All-Star z eksportu MDB
 *     tags: [MDB]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [extractionId]
 *             properties:
 *               extractionId:
 *                 type: string
 *                 format: uuid
 *                 example: 72500179-ca3f-4efb-a056-0a214a8cc3f1
 *               confirmOverwrite:
 *                 type: boolean
 *                 default: false
 *                 description: Potwierdzenie importu pliku, który nie jest nowszy niż ostatni
 *     responses:
 *       200:
 *         description: >
 *           Dane Team, Schedule i mecze All-Star zostały zaimportowane. Zwraca season,
 *           seasonDay, lastPlayedDay (albo null), teams, games (ligowe), exhibitionGames
 *           (pokazowe) i backupDirectory (albo null)
 *       400:
 *         description: Nieprawidłowy extractionId lub confirmOverwrite
 *       404:
 *         description: Nie znaleziono eksportu MDB
 *       409:
 *         description: >
 *           MDB_IMPORT_IN_PROGRESS (trwa inny import) albo
 *           MDB_IMPORT_CONFIRMATION_REQUIRED (plik nie jest nowszy niż ostatni import)
 *       422:
 *         description: Błędne dane w pliku (MDB_INVALID_DATA)
 */
router.post(
  '/import',
  requireRole('admin', 'komisz'),
  async (req: AuthRequest, res: Response): Promise<void> => {
    const extractionId = req.body?.extractionId;
    if (typeof extractionId !== 'string' || !UUID_REGEX.test(extractionId)) {
      res.status(400).json({
        message: 'Podaj poprawny extractionId otrzymany z endpointu /mdb/extract.',
      });
      return;
    }

    const confirmOverwrite = req.body?.confirmOverwrite;
    if (confirmOverwrite !== undefined && typeof confirmOverwrite !== 'boolean') {
      res.status(400).json({ message: 'Pole confirmOverwrite musi mieć wartość true albo false.' });
      return;
    }

    try {
      const result = await importMdb(DB_DIR, extractionId, {
        userId: req.user?.id ?? null,
        confirmOverwrite: confirmOverwrite === true,
      });

      // Dane są już w bazie, więc nieudany backup to ostrzeżenie przy 200, a nie 500
      const backupWarning = result.backupDirectory
        ? ''
        : ' Uwaga: nie udało się zrobić backupu eksportu.';
      res.json({
        message:
          `Zaimportowano lub zaktualizowano ${result.teams} drużyn, ${result.games} meczów ligowych ` +
          `i ${result.exhibitionGames} meczów pokazowych dla sezonu ${result.season}, dzień ${result.seasonDay}.${backupWarning}`,
        ...result,
      });
    } catch (error) {
      // 409 to oczekiwane odpowiedzi, nie awarie — nie zaśmiecamy nimi logów błędów
      if (error instanceof MdbImportInProgressError) {
        res.status(409).json({ code: 'MDB_IMPORT_IN_PROGRESS', message: error.message });
        return;
      }
      if (error instanceof MdbImportConfirmationRequiredError) {
        res.status(409).json({
          code: 'MDB_IMPORT_CONFIRMATION_REQUIRED',
          message: error.message,
          ...error.file,
          lastImport: error.lastImport,
        });
        return;
      }

      console.error('Błąd importu z MDB:', error);
      const message = error instanceof Error ? error.message : 'Nieznany błąd importu z MDB.';
      if (error instanceof MdbInvalidDataError) {
        res.status(422).json({ code: 'MDB_INVALID_DATA', message });
        return;
      }
      res.status(error instanceof MdbExtractionNotFoundError ? 404 : 500).json({ message });
    }
  },
);

export default router;
