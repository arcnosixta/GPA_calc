"use client";

import { useState, type FormEvent } from "react";
import { Button, Card, Field, Input, Select } from "@/components/ui";
import { dataErrorMessage } from "@/lib/data/errors";
import type { LetterGrade } from "@/lib/database";
import { saveAssessment, saveForecast, type StudentResult } from "@/lib/data/student";
import { assessmentComponentKeys, calculateAssessmentResult, effectiveAssessmentRk, gradeOptions, gradePoints, type SubjectAssessment } from "./integration-adapter";

function assessmentScores(result: StudentResult): SubjectAssessment {
  return {
    rk1: result.legacy_rk1,
    rk2: result.legacy_rk2,
    exam: result.exam,
    practice_rk1: result.practice_rk1,
    srsp_rk1: result.srsp_rk1,
    practice_rk2: result.practice_rk2,
    srsp_rk2: result.srsp_rk2,
  };
}

export function SupabaseAssessment({ result, forecast, onSaved }: { result: StudentResult; forecast?: LetterGrade; onSaved: () => Promise<void> }) {
  const [scores, setScores] = useState<SubjectAssessment>(() => assessmentScores(result));
  const [grade, setGrade] = useState<LetterGrade | "">(forecast ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const preview = calculateAssessmentResult(scores);
  const rk = effectiveAssessmentRk(scores);
  const fieldLabels = {
    practice_rk1: "Практика · РК1", srsp_rk1: "СРСП · РК1",
    practice_rk2: "Практика · РК2", srsp_rk2: "СРСП · РК2", exam: "Сессия",
  };
  async function save(event: FormEvent<HTMLFormElement>, kind: "assessment" | "forecast") {
    event.preventDefault();
    if (busy || !result.id) return;
    setBusy(true); setError(""); setMessage("");
    try {
      if (kind === "assessment") {
        const saved = await saveAssessment(result.id, {
          exam: scores.exam,
          practice_rk1: scores.practice_rk1 ?? null, srsp_rk1: scores.srsp_rk1 ?? null,
          practice_rk2: scores.practice_rk2 ?? null, srsp_rk2: scores.srsp_rk2 ?? null,
        });
        setScores(assessmentScores(saved));
      } else await saveForecast(result.id, grade || null);
      await onSaved();
      setMessage(kind === "assessment" ? "Баллы сохранены в аккаунте. Итог перечитан из базы." : "Прогноз сохранён отдельно от результатов.");
    } catch (error) { setError(dataErrorMessage(error)); }
    finally { setBusy(false); }
  }
  return <div className="space-y-6">
    <Card><form className="space-y-4" onSubmit={(event) => save(event, "assessment")}>
      <h2 className="text-lg font-semibold">Баллы</h2>
      <p className="text-sm leading-6 text-muted">Каждый балл — от 0 до 100. РК1 и РК2 рассчитываются как среднее практики и СРСП. Пустое поле означает, что балл ещё не известен; ноль учитывается в расчёте.</p>
      <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
        {([...assessmentComponentKeys, "exam"] as const).map((key) => <Field key={key} htmlFor={key} label={fieldLabels[key]}>
          <Input id={key} type="number" min={0} max={100} step="any" value={scores[key] ?? ""} onChange={(event) => { setScores({ ...scores, [key]: event.target.value === "" ? null : Number(event.target.value) }); setMessage(""); }} />
        </Field>)}
      </fieldset>
      <div aria-live="polite" className="space-y-3 rounded-lg border border-border p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          {(["rk1", "rk2"] as const).map((key) => {
            const legacy = key === "rk1"
              ? scores.practice_rk1 == null && scores.srsp_rk1 == null && scores.rk1 !== null
              : scores.practice_rk2 == null && scores.srsp_rk2 == null && scores.rk2 !== null;
            return <div key={key}><p className="font-semibold">{key === "rk1" ? "Итог РК1" : "Итог РК2"}: {rk[key] === null ? "—" : `${rk[key].toFixed(2)} из 100`}</p>
              <p className="mt-1 text-xs leading-5 text-muted">{legacy ? "Ранее сохранённый ручной балл. Заполните практику и СРСП для нового расчёта." : "Среднее практики и СРСП; для расчёта нужны оба балла."}</p></div>;
          })}
        </div>
        <p className="text-sm leading-6 text-muted">Итог предмета = РК1 × 30% + РК2 × 30% + сессия × 40%. Промежуточные РК не округляются при расчёте. Общий итог округляется до целого.</p>
        <p className="font-semibold">Предпросмотр: {preview ? `${preview.score} из 100 · ${preview.grade} · GPA ${gradePoints[preview.grade].toFixed(2)}` : "заполните практику, СРСП и сессию"}</p>
      </div>
      <p>Сохранённый результат: {result.final_score ?? "—"} · {result.grade ?? "без оценки"}{result.grade ? ` · GPA ${gradePoints[result.grade].toFixed(2)}` : ""}</p>
      <Button type="submit" disabled={busy}>Сохранить баллы</Button>
    </form></Card>
    <Card><form className="space-y-4" onSubmit={(event) => save(event, "forecast")}>
      <h2 className="text-lg font-semibold">Прогноз</h2>
      <Field htmlFor="forecast" label="Ожидаемая оценка"><Select id="forecast" value={grade} disabled={busy} onChange={(event) => { setGrade(event.target.value as LetterGrade | ""); setMessage(""); }}>
        <option value="">Без предположения</option>{gradeOptions.map((item) => <option key={item}>{item}</option>)}
      </Select></Field>
      <Button type="submit" disabled={busy}>Сохранить прогноз</Button>
    </form></Card>
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
  </div>;
}
