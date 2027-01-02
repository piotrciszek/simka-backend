// Sztuczne opóźnienie do testów ręcznych: import 2 tabel trwa ułamek sekundy, więc bez
// niego nie da się zobaczyć postępu ani zrestartować serwera w trakcie transakcji.

const MAX_DELAY_MS = 60_000;

export async function devImportDelay(): Promise<void> {
  // Warunek "=== development", a nie "!== production": serwer bez ustawionego NODE_ENV
  // nie może dostać opóźnienia
  if (process.env.NODE_ENV !== 'development') {
    return;
  }

  const requested = Number(process.env.MDB_IMPORT_DELAY_MS);
  if (!Number.isFinite(requested) || requested <= 0) {
    return;
  }

  const delayMs = Math.min(requested, MAX_DELAY_MS);
  console.warn(`Import MDB: sztuczne opóźnienie ${delayMs} ms (MDB_IMPORT_DELAY_MS).`);
  await new Promise(resolve => setTimeout(resolve, delayMs));
}
