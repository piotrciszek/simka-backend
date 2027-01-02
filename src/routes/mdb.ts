import { Router, Response } from 'express';
import path from 'path';
import { AuthRequest, authenticate, requireRole } from '../middleware/auth';
import { extractMdb, MdbSourceNotFoundError } from '../services/mdbExtractionService';
import { MdbInvalidDataError } from '../services/mdbData';
import {
  findLastSuccessfulImport,
  getCurrentImport,
  getImportDetails,
  requiresOverwriteConfirmation,
} from '../services/mdbImportHistoryService';
import {
  MdbExtractionNotFoundError,
  MdbImportConfirmationRequiredError,
  MdbImportInProgressError,
  startMdbImport,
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
 *     summary: Uruchamia w tle import Team oraz meczów ligowych i All-Star z eksportu MDB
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
 *       202:
 *         description: >
 *           Plik przeszedł walidację, import trwa w tle. Zwraca importId, extractionId,
 *           season i seasonDay. Wynik: GET /mdb/imports/{id}
 *       400:
 *         description: Nieprawidłowy extractionId lub confirmOverwrite
 *       404:
 *         description: Nie znaleziono eksportu MDB
 *       409:
 *         description: >
 *           MDB_IMPORT_IN_PROGRESS (trwa inny import; importId albo null) albo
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
      const started = await startMdbImport(DB_DIR, extractionId, {
        userId: req.user?.id ?? null,
        confirmOverwrite: confirmOverwrite === true,
      });

      // 202: przyjęte do realizacji. Wynik klient sprawdza pod /mdb/imports/:id
      res.status(202).json({
        message: `Import sezonu ${started.season}, dzień ${started.seasonDay} trwa w tle.`,
        ...started,
      });
    } catch (error) {
      // 409 to oczekiwane odpowiedzi, nie awarie — nie zaśmiecamy nimi logów błędów
      if (error instanceof MdbImportInProgressError) {
        res.status(409).json({
          code: 'MDB_IMPORT_IN_PROGRESS',
          message: error.message,
          importId: error.importId,
        });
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

/**
 * @swagger
 * /mdb/imports/current:
 *   get:
 *     summary: Trwający albo przerwany import MDB
 *     tags: [MDB]
 *     responses:
 *       200:
 *         description: >
 *           { import } - najnowszy import, gdy ma status running lub interrupted,
 *           w przeciwnym razie null. Pola jak w GET /mdb/imports/{id}
 */
// Musi być przed /imports/:id, inaczej "current" zostałoby potraktowane jako id
router.get(
  '/imports/current',
  requireRole('admin', 'komisz'),
  async (_req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.json({ import: await getCurrentImport() });
    } catch (error) {
      console.error('Błąd odczytu bieżącego importu MDB:', error);
      res.status(500).json({ message: 'Nie udało się odczytać stanu importu.' });
    }
  },
);

/**
 * @swagger
 * /mdb/imports/{id}:
 *   get:
 *     summary: Status i postęp importu MDB
 *     tags: [MDB]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: >
 *           status (running, success, failed, interrupted), finished, season, seasonDay,
 *           lastPlayedDay, tables (name, status, rowsWritten, rowsDeleted), warnings,
 *           errorCode, errorMessage, backupDirectory
 *       400:
 *         description: Nieprawidłowe id
 *       404:
 *         description: Nie ma importu o tym id
 */
router.get(
  '/imports/:id',
  requireRole('admin', 'komisz'),
  async (req: AuthRequest, res: Response): Promise<void> => {
    const importId = Number(req.params.id);
    if (!Number.isSafeInteger(importId) || importId <= 0) {
      res.status(400).json({ message: 'Podaj poprawne id importu.' });
      return;
    }

    try {
      const details = await getImportDetails(importId);
      if (!details) {
        res.status(404).json({ message: `Nie znaleziono importu o id ${importId}.` });
        return;
      }
      res.json(details);
    } catch (error) {
      console.error('Błąd odczytu statusu importu MDB:', error);
      res.status(500).json({ message: 'Nie udało się odczytać stanu importu.' });
    }
  },
);

export default router;
