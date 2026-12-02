"use client";

import { useState, type FormEvent } from "react";
import { Button, Card, Field, Select } from "@/components/ui";
import { dataErrorMessage, invalid } from "@/lib/data/errors";
import { addSubject, type StudyData } from "@/lib/data/student";

export function SupabasePlanSetup({ data, year, groupId, onSaved }: { data: StudyData; year: string; groupId: string; onSaved: () => Promise<void> }) {
  const [semester, setSemester] = useState(() => String(data.semesters.find((item) => data.plans.some((plan) => plan.group_id === groupId && plan.semester === item.number))?.number ?? data.semesters[0]?.number ?? ""));
  const [subject, setSubject] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const groupSync = data.groupSync;
  if (!groupSync) return <Card><p role="status">Групповой план ещё не загружен. Откройте учебную страницу повторно.</p></Card>;
  const groupItems = data.plans.filter((item) => item.group_id === groupId && groupSync.semesters.includes(item.semester) && data.subjects.some((subject) => subject.id === item.subject_id));
  const selectedSubject = data.subjects.find((item) => item.id === subject);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try {
      if (!subject) invalid("Выберите предмет.");
      if (selectedSubject?.credits == null) invalid("Администратор или модератор должен сначала назначить предмету кредиты.");
      await addSubject(subject, year, Number(semester));
      await onSaved();
      setMessage("Предмет есть в вашем плане. Повторное добавление не создаёт копию.");
    } catch (error) { setError(dataErrorMessage(error)); }
    finally { setBusy(false); }
  }
  return <div className="space-y-6"><Card className="space-y-4">
    <h2 className="text-lg font-semibold">Предметы группы добавляются автоматически</h2>
    <p className="text-sm text-muted">Опубликованный план вашей группы синхронизируется с личным планом за {groupSync.academic_year} при заполнении профиля и загрузке учебных страниц. Оценки у каждого студента свои. Прежние предметы, названия, кредиты и оценки сохраняются при смене группы.</p>
    <p className="text-sm text-muted">Архивные предметы и закрытые семестры не добавляются автоматически. Предмет без кредитов появится после их назначения при следующей загрузке.</p>
    {groupSync.pending_count > 0 && <p role="status" className="text-sm">Ожидают назначения кредитов: {groupSync.pending_count}. Администратор или модератор должен заполнить их в каталоге.</p>}
    {year !== groupSync.academic_year && <p className="text-sm">Вы просматриваете {year}. Автоматическое добавление относится только к текущему учебному году {groupSync.academic_year}; архив не заполняется.</p>}
    {groupItems.length ? <ul className="space-y-2">{groupItems.map((item) => {
      const planned = data.subjects.find((subject) => subject.id === item.subject_id)!;
      const saved = data.results.some((result) => result.subject_id === item.subject_id && result.semester === item.semester && result.academic_year === groupSync.academic_year);
      return <li key={`${item.subject_id}:${item.semester}`} className="text-sm">{planned.title} · семестр {item.semester} · {saved ? "Есть в личном плане" : planned.credits === null ? "Кредиты не заданы" : "Появится при следующей синхронизации"}</li>;
    })}</ul> : <p className="text-sm">Для текущего курса нет доступных опубликованных предметов группы. Дополнительный предмет можно выбрать вручную.</p>}
  </Card><Card><form onSubmit={save} className="space-y-4">
    <h2 className="text-lg font-semibold">Дополнительный предмет · {year}</h2>
    <Field htmlFor="plan-semester" label="Семестр"><Select id="plan-semester" value={semester} disabled={busy} required onChange={(event) => setSemester(event.target.value)}>
      {data.semesters.map((item) => <option key={item.number} value={item.number}>{item.title} · {Math.ceil(item.number / 2)} курс, {(item.number - 1) % 2 + 1} семестр</option>)}
    </Select></Field>
    <Field htmlFor="plan-subject" label="Предмет из опубликованного каталога"><Select id="plan-subject" value={subject} disabled={busy} required onChange={(event) => setSubject(event.target.value)}>
      <option value="">Выберите предмет</option>{data.subjects.map((item) => <option key={item.id} value={item.id} disabled={item.credits === null}>{item.title} · {item.credits === null ? "Кредиты не заданы" : `${item.credits} кр.`}</option>)}
    </Select></Field>
    {data.subjects.some((item) => item.credits === null) && <p className="text-sm text-muted">Предметы без кредитов пока недоступны для добавления. Кредиты назначает администратор или модератор.</p>}
    <Button type="submit" disabled={busy || !data.semesters.length || selectedSubject?.credits == null}>{busy ? "Сохраняем…" : "Добавить в план"}</Button>
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
  </form></Card></div>;
}
