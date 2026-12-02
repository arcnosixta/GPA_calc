"use client";

import Link from "next/link";
import { Card } from "@/components/ui";

export function GradeForecast() {
  return <Card>
    <h2 className="text-lg font-semibold">Автоматический прогноз GPA</h2>
    <p className="mt-2 text-sm leading-6 text-muted">В демонстрационном плане нет недельных данных для прогноза. В реальном аккаунте он рассчитывается по сохранённым лекциям, практике и СРСП с учётом направления результатов.</p>
    <Link href="/login" className="mt-4 inline-block text-sm underline">Открыть аккаунт</Link>
  </Card>;
}
