import type { SupabaseClient } from "@supabase/supabase-js";
import type { Tables } from "@/lib/database";
import type { CalendarTerm } from "@/lib/catalog-calendars";
import {
  calendarPeriodPayload, calendarRangeKeys, calendarTerm, calendarTermColumns,
  legacyCalendarTerm, legacyCalendarTermColumns, missingCalendarPeriods, sameCalendarRange,
  type CalendarDatabase, type CalendarTermIdentity,
} from "./calendar-periods";
import { invalid } from "./errors";
import { requireUser } from "./profile";
import { readCalendars, validateYear } from "./student";

// Управление и студенческий экран читают один и тот же справочник.
export { readCalendars };
export type CalendarData = Awaited<ReturnType<typeof readCalendars>>;
export type CalendarMetadata = Pick<Tables<"academic_calendars">, "scope" | "source_id" | "status">;
export type SourceFields = Pick<Tables<"academic_sources">, "title" | "url" | "scope" | "checked_at" | "note">;

export async function saveCalendarTerm(row: CalendarTermIdentity, year: string, draft: CalendarTerm) {
  validateYear(year);
  const { id, calendar_id, season } = row;
  const term = { ...draft, id, calendar_id, season, session: draft.session ?? null };
  const periods = calendarPeriodPayload(term, year);
  const { client } = await requireUser();
  const result = await (client as SupabaseClient<CalendarDatabase>).rpc("calendar_periods_save", {
    p_term_id: id, p_calendar_id: calendar_id, p_periods: periods,
  });
  if (result.error?.code === "PGRST202" && result.error.message.includes("calendar_periods_save")) {
    invalid("База ещё не поддерживает сохранение сроков. Повторите после обновления сервера.");
  }
  if (result.error) throw result.error;
  const unconfirmed = "Сохранение семестра не подтверждено. Перечитайте сроки из базы.";
  if (!Array.isArray(result.data) || result.data.length !== periods.length || result.data.some((period) => period?.term_id !== id)) {
    invalid(unconfirmed);
  }
  const saved = calendarTerm({ id, calendar_id, season, calendar_periods: result.data });
  if (calendarRangeKeys.some((key) => !sameCalendarRange(saved[key], term[key]))) invalid(unconfirmed);
  return saved;
}

export async function readCalendarTerm({ id, calendar_id }: CalendarTermIdentity) {
  const { client } = await requireUser();
  const calendarClient = client as SupabaseClient<CalendarDatabase>;
  const result = await calendarClient.from("calendar_terms").select(calendarTermColumns)
    .eq("id", id).eq("calendar_id", calendar_id).single();
  if (!result.error) return calendarTerm(result.data);
  if (!missingCalendarPeriods(result.error)) throw result.error;
  const legacy = await calendarClient.from("calendar_terms").select(legacyCalendarTermColumns)
    .eq("id", id).eq("calendar_id", calendar_id).single();
  if (legacy.error) throw legacy.error;
  return legacyCalendarTerm(legacy.data);
}

export async function saveCalendarMetadata(id: string, fields: CalendarMetadata) {
  const scope = fields.scope.trim();
  if (!scope || scope.length > 240) invalid("Укажите область применения длиной до 240 символов.");
  if (!["official", "demo", "local"].includes(fields.status)) invalid("Выберите статус календаря.");
  if (fields.status === "official" && !fields.source_id) invalid("Для официального календаря выберите источник.");
  const { client } = await requireUser();
  const result = await client.from("academic_calendars").update({ scope, source_id: fields.source_id || null, status: fields.status })
    .eq("id", id).select("*").single();
  if (result.error) throw result.error;
  if (!result.data || result.data.id !== id) invalid("Сохранение описания не подтверждено. Перезагрузите календарь.");
  return result.data;
}

export async function saveCalendarSource(id: string, fields: SourceFields) {
  const title = fields.title.trim(), scope = fields.scope.trim(), url = fields.url.trim();
  if (!title || title.length > 240 || !scope || scope.length > 240) invalid("Название и область источника должны содержать от 1 до 240 символов.");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !parsed.hostname || /\s/.test(url)) invalid("Укажите прямую HTTPS-ссылку на источник.");
  } catch { invalid("Укажите прямую HTTPS-ссылку на источник."); }
  const date = new Date(`${fields.checked_at}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.checked_at) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== fields.checked_at) invalid("Укажите существующую дату сверки источника.");
  const { client } = await requireUser();
  const result = await client.from("academic_sources").update({ title, scope, url, checked_at: fields.checked_at, note: fields.note.trim() })
    .eq("id", id).select("*").single();
  if (result.error) throw result.error;
  if (!result.data || result.data.id !== id) invalid("Сохранение источника не подтверждено. Перезагрузите календарь.");
  return result.data;
}
