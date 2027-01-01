// Kolejność stanów gry z pliku MDB: który (sezon, dzień) jest wcześniejszy, a który późniejszy.
// Osobny plik bez zależności od bazy — to czysta logika, którą da się sprawdzić w izolacji.
//
// Dni nie można porównywać liczbowo, bo sezon biegnie 170…185 → 0…168: po "End Season"
// licznik startuje od 170 (offseason), a po dniu 185 wraca do 0. Dzień 0 jest więc
// PÓŹNIEJSZY niż dzień 185 tego samego sezonu. Szczegóły: MDB_MIGRACJA.md, pkt 10.3.

import type { MdbSeasonInfo } from './mdbData';

// Pierwszy dzień offseason, czyli początek nowego sezonu
const OFFSEASON_FIRST_DAY = 170;

// Przesunięcie dni rozgrywkowych, żeby wszystkie wypadały po offseason (którego pozycje
// liczymy od zera)
const IN_SEASON_OFFSET = 1000;

// Przyjmuje cały stan, nie sam dzień: od etapu 2 offseason będzie też wymagał braku
// rozegranych meczów, więc zmieni się tylko ta funkcja
function isOffseason({ seasonDay }: MdbSeasonInfo): boolean {
  return seasonDay >= OFFSEASON_FIRST_DAY;
}

function dayPosition(state: MdbSeasonInfo): number {
  return isOffseason(state)
    ? state.seasonDay - OFFSEASON_FIRST_DAY
    : state.seasonDay + IN_SEASON_OFFSET;
}

/** @returns liczba ujemna, gdy `a` jest wcześniejszy niż `b`; 0 — ten sam; dodatnia — późniejszy */
export function compareMdbStates(a: MdbSeasonInfo, b: MdbSeasonInfo): number {
  return a.season !== b.season ? a.season - b.season : dayPosition(a) - dayPosition(b);
}
