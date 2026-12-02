import type { Tables } from "@/lib/database";
import type { Database, Json } from "@/lib/database.types";
import { validateCalendarTerm, type CalendarRange, type CalendarTerm } from "@/lib/catalog-calendars";
import { invalid } from "./errors";

export const calendarRangeKeys = ["period", "rk1", "rk2", "session"] as const;
export const calendarRangeNames = { period: "Период семестра", rk1: "РК1", rk2: "РК2", session: "Сессия" };
export const calendarSeasonNames = { autumn: "Осенний семестр", spring: "Весенний семестр" } as const;
const periodKinds = { period: "study", rk1: "rk1", rk2: "rk2", session: "session" } as const;
type PeriodKind = typeof periodKinds[keyof typeof periodKinds];

type CalendarPeriodFields = {
  kind: PeriodKind;
  range_kind: "dates" | "weeks";
  starts_on: string | null;
  ends_on: string | null;
  start_week: number | null;
  end_week: number | null;
};
type CalendarPeriodRow = CalendarPeriodFields & { id: string; term_id: string };
type CalendarTermRecord = Pick<Tables<"calendar_terms">, "id" | "calendar_id" | "season">;
export type CalendarTermIdentity = Omit<CalendarTermRecord, "season"> & Pick<CalendarTerm, "season">;
export type PublishedCalendarTerm = CalendarTerm & CalendarTermIdentity & { session: CalendarRange };
type CalendarTermRow = CalendarTermRecord & { calendar_periods: CalendarPeriodRow[] };

// Kural regenerates the shared Database type after the cloud migration.
export type CalendarDatabase = Database & {
  public: Database["public"] & {
    Tables: Database["public"]["Tables"] & {
      calendar_periods: {
        Row: CalendarPeriodRow;
        Insert: never;
        Update: never;
        Relationships: [{
          foreignKeyName: "calendar_periods_term_id_fkey";
          columns: ["term_id"];
          isOneToOne: false;
          referencedRelation: "calendar_terms";
          referencedColumns: ["id"];
        }];
      };
    };
    Functions: Database["public"]["Functions"] & {
      calendar_periods_save: {
        Args: { p_term_id: string; p_calendar_id: string; p_periods: Json };
        Returns: CalendarPeriodRow[];
      };
    };
  };
};

export const calendarTermColumns = "id,calendar_id,season,calendar_periods(id,term_id,kind,range_kind,starts_on,ends_on,start_week,end_week)";

function calendarSeason(season: string): CalendarTerm["season"] {
  if (season !== "autumn" && season !== "spring") invalid("Не удалось прочитать сроки семестра.");
  return season;
}

function validatedCalendarTerm(term: PublishedCalendarTerm) {
  const error = validateCalendarTerm(term);
  if (error) invalid(error);
  return term;
}

// Vercel can deploy the new browser client before the cloud migration is applied.
// Only a missing PostgREST relationship permits the read-only legacy projection.
export function missingCalendarPeriods(error: { code: string; message: string; details: string }) {
  const references = `${error.message} ${error.details}`;
  return error.code === "PGRST200" && references.includes("calendar_terms") && references.includes("calendar_periods");
}

export const legacyCalendarTermColumns = "id,calendar_id,season,period,rk1,rk2";
export function legacyCalendarTerm(row: Tables<"calendar_terms">): PublishedCalendarTerm {
  return validatedCalendarTerm({
    id: row.id, calendar_id: row.calendar_id, season: calendarSeason(row.season),
    period: row.period as CalendarRange, rk1: row.rk1 as CalendarRange, rk2: row.rk2 as CalendarRange, session: null,
  });
}

export function calendarTerm(row: CalendarTermRow): PublishedCalendarTerm {
  const { id, calendar_id, season, calendar_periods } = row;
  if (!Array.isArray(calendar_periods)) invalid("Не удалось прочитать сроки семестра.");
  const term: PublishedCalendarTerm = { id, calendar_id, season: calendarSeason(season), period: null, rk1: null, rk2: null, session: null };

  for (const period of calendar_periods) {
    const key = calendarRangeKeys.find((key) => periodKinds[key] === period?.kind);
    if (!key || term[key] !== null || typeof period.id !== "string" || period.term_id !== id) {
      invalid("Не удалось прочитать сроки семестра.");
    }

    if (period.range_kind === "dates" && typeof period.starts_on === "string" && typeof period.ends_on === "string" &&
        period.start_week === null && period.end_week === null) {
      term[key] = { kind: "dates", start: period.starts_on, end: period.ends_on };
    } else if (period.range_kind === "weeks" && typeof period.start_week === "number" && typeof period.end_week === "number" &&
        period.starts_on === null && period.ends_on === null) {
      term[key] = { kind: "weeks", start: period.start_week, end: period.end_week };
    } else {
      invalid("Не удалось прочитать сроки семестра.");
    }
  }

  return validatedCalendarTerm(term);
}

export function calendarPeriodPayload(term: PublishedCalendarTerm, year: string): CalendarPeriodFields[] {
  const error = validateCalendarTerm(term);
  if (error) invalid(error);
  const periods: CalendarPeriodFields[] = [];
  for (const key of calendarRangeKeys) {
    const range = term[key];
    if (!range) continue;
    if (range.kind === "dates") {
      if (range.start < `${year.slice(0, 4)}-01-01` || range.end > `${year.slice(5)}-12-31`) {
        invalid("Даты должны относиться к выбранному учебному году.");
      }
      periods.push({ kind: periodKinds[key], range_kind: "dates", starts_on: range.start, ends_on: range.end, start_week: null, end_week: null });
    } else {
      periods.push({ kind: periodKinds[key], range_kind: "weeks", starts_on: null, ends_on: null, start_week: range.start, end_week: range.end });
    }
  }
  return periods;
}

export function sameCalendarRange(first: CalendarRange, second: CalendarRange) {
  if (!first || !second) return first === second;
  return first.kind === second.kind && first.start === second.start && first.end === second.end;
}
