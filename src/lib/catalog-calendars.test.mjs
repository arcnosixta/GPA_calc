import assert from "node:assert/strict";
import { test } from "node:test";
import { browser as createTestBrowser } from "./browser-test-runtime.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
function browser() {
  return { calendars: createTestBrowser().loadProject("src/lib/catalog-calendars.ts") };
}
const termsFixture = [
  {
    id: "autumn", season: "autumn",
    period: { kind: "dates", start: "2026-09-01", end: "2026-12-11" },
    rk1: { kind: "dates", start: "2026-10-19", end: "2026-10-23" },
    rk2: { kind: "dates", start: "2026-12-07", end: "2026-12-11" },
  },
  {
    id: "spring", season: "spring",
    period: { kind: "dates", start: "2027-01-25", end: "2027-05-10" },
    rk1: { kind: "dates", start: "2027-03-16", end: "2027-03-20" },
    rk2: { kind: "dates", start: "2027-05-03", end: "2027-05-10" },
  },
];

test("форматирование сохраняет диапазон дат или недель, отсутствие срока явно обозначено", () => {
  const { formatCalendarRange } = browser().calendars;
  assert.equal(formatCalendarRange(null), "Срок не указан");
  assert.equal(formatCalendarRange({ kind: "weeks", start: 6, end: 8 }), "Недели 6–8");
  assert.equal(formatCalendarRange({ kind: "weeks", start: 7, end: 7 }), "7-я неделя");
  assert.equal(formatCalendarRange({ kind: "dates", start: "2026-10-19", end: "2026-10-23" }), "19.10.2026 — 23.10.2026");
});

test("опубликованные даты сохраняют день по обе стороны линии перемены дат", () => {
  const previousZone = process.env.TZ;
  try {
    for (const zone of ["Pacific/Honolulu", "Pacific/Kiritimati"]) {
      process.env.TZ = zone;
      const { formatPublishedCalendarRange } = browser().calendars;
      assert.match(formatPublishedCalendarRange({ kind: "dates", start: "2028-02-29", end: "2028-02-29" }), /^29 февраля 2028/);
      assert.match(formatPublishedCalendarRange({ kind: "dates", start: "2028-12-01", end: "2028-12-15" }), /^1–15 декабря 2028/);
      assert.equal(formatPublishedCalendarRange({ kind: "weeks", start: 16, end: 18 }), "Недели 16–18");
      assert.equal(formatPublishedCalendarRange(null), "Сроки не опубликованы");
      assert.equal(formatPublishedCalendarRange({ kind: "dates", start: "2027-02-29", end: "2027-02-29" }), "Проверьте границы диапазона");
    }
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test("проверка отклоняет невозможные даты, обратные диапазоны и неверный порядок РК", () => {
  const runtime = browser();
  const original = structuredClone(termsFixture);
  const cases = [
    (terms) => { terms[0].rk1.start = "2026-02-30"; },
    (terms) => { terms[0].rk1.start = "2026-10-24"; },
    (terms) => { terms[0].rk1 = { kind: "weeks", start: 7.5, end: 8 }; },
    (terms) => { terms[0].rk1 = { kind: "weeks", start: 0, end: 8 }; },
    (terms) => { terms[0].rk1 = { kind: "weeks", start: 7, end: 54 }; },
    (terms) => { terms[0].rk1.start = "2026-08-31"; },
    (terms) => { terms[0].rk2.start = terms[0].rk1.end; },
    (terms) => { terms[1].season = "autumn"; },
    (terms) => { terms[1].id = terms[0].id; },
    (terms) => { terms.pop(); },
  ];
  assert.equal(runtime.calendars.validateCalendarTerms(original), null);
  for (const change of cases) {
    const terms = plain(original);
    change(terms);
    assert.equal(typeof runtime.calendars.validateCalendarTerms(terms), "string");
  }
  const unknownDates = original.map((term) => ({ ...term, period: null, rk1: null, rk2: null }));
  assert.equal(runtime.calendars.validateCalendarTerms(unknownDates), null);
});
