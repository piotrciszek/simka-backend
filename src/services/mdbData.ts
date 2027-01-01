// Walidacja danych z eksportu MDB, wspólna dla extract i import.
// Osobny plik, bo oba serwisy jej potrzebują, a import już zależy od extract
// (trzymanie tego w którymkolwiek z nich groziłoby cyklem importów).

// Błąd danych w pliku (HTTP 422) — w odróżnieniu od awarii bazy czy dysku (HTTP 500).
// Ponowienie tego samego pliku nic tu nie da, trzeba wgrać poprawny.
export class MdbInvalidDataError extends Error {}

export interface MdbSeasonInfo {
  season: number;
  seasonDay: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUnsignedSmallInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 65535;
}

export function readSeasonInfo(data: Record<string, unknown>): MdbSeasonInfo {
  const seasonInfo = data.SeasonInfo;
  if (!Array.isArray(seasonInfo) || seasonInfo.length !== 1 || !isRecord(seasonInfo[0])) {
    throw new MdbInvalidDataError('Eksport MDB musi zawierać dokładnie jeden rekord SeasonInfo.');
  }

  const { Season: season, SeasonDay: seasonDay } = seasonInfo[0];
  if (!isUnsignedSmallInt(season)) {
    throw new MdbInvalidDataError('SeasonInfo.Season musi być liczbą całkowitą z zakresu 0–65535.');
  }
  if (!isUnsignedSmallInt(seasonDay)) {
    throw new MdbInvalidDataError(
      'SeasonInfo.SeasonDay musi być liczbą całkowitą z zakresu 0–65535.',
    );
  }

  return { season, seasonDay };
}
