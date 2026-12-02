"use client";

import { useEffect, useState } from "react";
import { Button, Card } from "@/components/ui";
import { formatPublishedCalendarRange } from "@/lib/catalog-calendars";
import { calendarRangeKeys, calendarRangeNames, calendarSeasonNames } from "@/lib/data/calendar-periods";
import { dataErrorMessage } from "@/lib/data/errors";
import { readCalendars, type CalendarData } from "@/lib/data/calendars";

export function SupabaseCalendar({ universityId, year }: { universityId: string; year: string }) {
  const [state, setState] = useState<{ data?: CalendarData; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let requestId = 0;
    function read() {
      const pending = ++requestId;
      readCalendars(universityId, year).then((data) => { if (pending === requestId) setState({ data }); })
        .catch((error) => { if (pending === requestId) setState({ error: dataErrorMessage(error) }); });
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) read();
    }
    read();
    window.addEventListener("pageshow", restore);
    return () => {
      requestId++;
      window.removeEventListener("pageshow", restore);
    };
  }, [universityId, year, attempt]);
  return <Card className="space-y-4">
    <h2 className="text-lg font-semibold">Учебный календарь · {year}</h2>
    {state.error ? <><p role="alert">{state.error}</p><Button onClick={() => { setState({}); setAttempt(attempt + 1); }}>Повторить</Button></> : !state.data ? <p role="status">Загружаем календарь…</p> : !state.data.calendars.length ? <p>Сроки не опубликованы для вашего вуза и учебного года.</p> : state.data.calendars.map((calendar) => {
      const source = state.data?.sources.find((item) => item.id === calendar.source_id);
      const terms = state.data?.terms.filter((term) => term.calendar_id === calendar.id) ?? [];
      return <section key={calendar.id} className="space-y-3 border-t border-border pt-4">
        <h3 className="font-semibold">{calendar.scope}</h3>
        <p className="text-sm">{calendar.status === "official" ? "Официальный календарь" : calendar.status === "demo" ? "Демонстрационный пример из каталога" : "Локальный календарь вуза"}</p>
        {Object.entries(calendarSeasonNames).map(([season, title]) => {
          const term = terms.find((item) => item.season === season);
          return <div key={season} className="space-y-1 text-sm">
            <h4 className="font-semibold">{title}</h4>
            {term ? <dl className="space-y-1">{calendarRangeKeys.map((key) => <div key={key} className="flex flex-wrap gap-x-1">
              <dt>{calendarRangeNames[key]}:</dt><dd>{formatPublishedCalendarRange(term[key])}</dd>
            </div>)}</dl> : <p>Сроки не опубликованы.</p>}
          </div>;
        })}
        {source && source.url.startsWith("https://") && <a className="break-words underline" href={source.url} target="_blank" rel="noopener noreferrer">{source.title} · проверено {source.checked_at}</a>}
      </section>;
    })}
  </Card>;
}
