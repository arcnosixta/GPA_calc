# Акылбек — студенческая часть ScholarPath

## Текущая карта кода: 10 декабря 2026

Приложение работает через Supabase Auth и PostgreSQL. Вход, роль и профиль относятся к настоящему аккаунту. Учебные данные и цели читаются из базы данных и сохраняются в ней.

| Область | Основные файлы |
| --- | --- |
| Вход, регистрация и восстановление доступа | `src/components/auth/supabase-auth-form.tsx` |
| Заполнение учебного профиля | `src/components/auth/supabase-profile-form.tsx` |
| Сессия, загрузка данных и выбор студенческого экрана | `src/components/student/supabase-workspace.tsx` |
| Главная, предметы, прогресс и автоматический прогноз | `src/components/student/learning-overview.tsx`, `src/lib/learning-analytics.ts` |
| Поиск и фильтр предметов | `src/components/student/subject-list-filters.tsx` |
| Ввод и сохранение недельных баллов, РК и сессии | `src/components/student/supabase-assessment.tsx`, `weekly-grade-table.tsx` в той же папке |
| Шкала оценок, GPA и формула 15-недельного семестра | `src/components/student/integration-adapter.ts`, `src/lib/weekly-grading.ts` |
| Учебные цели и объяснение результата | `src/components/student/study-goal-panel.tsx`, `study-goals-page.tsx`, `use-persisted-study-goals.ts` в той же папке |
| Адаптеры учебных данных и целей | `src/lib/data/student.ts`, `weekly-assessments.ts`, `study-goals.ts` в той же папке |
| Личный профиль и оформление | `src/components/profile/personal-profile.tsx`, `src/lib/data/profile.ts`, `profile-cosmetics.ts` в той же папке |

Студенческие страницы в `src/app/(workspace)/` задают маршруты и метаданные; содержимое личных разделов формирует `SupabaseWorkspace`. Адрес `/setup` перенаправляет к предметам. Профиль открывается по `/profile`, учебные цели — по `/progress/goals`.

Семестр содержит 15 недель: 7 до первого РК и 8 до второго. Прогноз рассчитывается по заполненным недельным баллам. Учебная цель задаётся отдельно и не изменяет фактические оценки, прогноз, кредиты или награды.

### Запуск и проверка текущей версии

Настройка подключения описана в [README](README.md#запуск-проекта): обязательны `NEXT_PUBLIC_SUPABASE_URL` и `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` в `.env.local`. Для проверки пользовательского пути нужен аккаунт Supabase и опубликованный учебный каталог.

Команды для повторной проверки:

```text
npm run lint
npm run build
node --test src/components/student/gpa.test.mjs src/components/student/grading-qa.test.mjs src/lib/weekly-grading.test.mjs
node --test src/components/student/study-goal-ui.test.mjs src/components/student/use-persisted-study-goals.test.mjs src/lib/study-goals.test.mjs
```

В PowerShell при запрете запуска `npm.ps1` используется `npm.cmd`. Список команд не является отчётом об их выполнении после каждого изменения.
