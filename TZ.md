# ScholarPath — техническое описание проекта

ScholarPath — учебное веб-приложение для ведения личного учебного плана, учёта оценок и расчёта GPA. Интерфейс использует TypeScript, React, Next.js App Router и Tailwind CSS. Авторизация работает через Supabase Auth, учебные данные хранятся в PostgreSQL.

## 1. Страницы и структура кода

Маршруты находятся в `src/app`, компоненты — в `src/components`. Группы `(auth)` и `(workspace)` задают общие оболочки страниц. Реестр адресов, перенаправлений и правил навигации находится в [site-routes.ts](src/lib/site-routes.ts).

| Раздел | Основной код |
| --- | --- |
| Вход, регистрация, подтверждение email и восстановление доступа | [SupabaseAuthForm](src/components/auth/supabase-auth-form.tsx), [callback](src/app/auth/callback/route.ts) |
| Загрузка аккаунта, профиля и учебных данных | [SupabaseWorkspace](src/components/student/supabase-workspace.tsx) |
| Главная, предметы, прогресс и прогноз | [LearningOverview](src/components/student/learning-overview.tsx), [learning-analytics.ts](src/lib/learning-analytics.ts) |
| Ведомость предмета: недели, РК и сессия | [SupabaseAssessment](src/components/student/supabase-assessment.tsx) |
| Учебные цели GPA | [StudyGoalsPage](src/components/student/study-goals-page.tsx), [study-goals.ts](src/lib/study-goals.ts) |
| Личный и публичный профиль | [Компоненты профиля](src/components/profile) |
| Каталог, учебные планы, календари, пользователи и архив | [DatabaseManagement](src/components/management/database-management.tsx) |
| Рейтинги, викторина, XP и магазин | [GamificationWorkspace](src/components/gamification/gamification-workspace.tsx) |

`/setup` перенаправляет к `/subjects`. Общую оболочку задаёт `WorkspaceShell`, общие кнопки и формы находятся в `src/components/ui`, стили — в `src/app/globals.css`.

## 2. Авторизация и сохранение данных

Клиенты Supabase находятся в `src/lib/supabase`, операции чтения и записи — в `src/lib/data`. `src/proxy.ts` обновляет cookie-сессию. Серверные API проверяют аккаунт, а политики RLS и ограничения БД определяют доступ к данным.

Личные планы, оценки, цели и оформление профиля привязаны к аккаунту. Каталоги вузов, групп, предметов и календарей читаются из БД. Миграции и серверные функции находятся в `supabase/`. Отсутствующая конфигурация и ошибки соединения показываются пользователю как ошибки.

Права задаются ролями `student`, `moderator`, `admin`. Модератор работает в назначенной области, администратор управляет разрешёнными справочниками и ролями. Клиентское меню не заменяет серверные проверки.

## 3. Оценки, GPA и учебные цели

Семестр содержит 15 недель: 7 до первого РК и 8 до второго. Недельная ведомость учитывает лекции, практику, СРСП, РК1, РК2 и сессию. Пустое значение отличается от нуля. Точные формулы и правила расчёта описаны в [weekly-grades.md](docs/weekly-grades.md).

Шкала оценок и взвешенный GPA находятся в `src/components/student/integration-adapter.ts`. Недельный расчёт — в `src/lib/weekly-grading.ts`, прогноз — в `src/lib/learning-analytics.ts`. Учебная цель задаётся отдельно от фактических оценок и не изменяет прогноз, кредиты или награды. [Контракт целей](docs/study-goals-contract.md).

## 4. Профиль и игровые функции

Профиль использует сохранённые данные аккаунта и выбранное оформление. Изображения проходят серверную проверку; доступ к медиа организован через отдельный шлюз. Магазин использует кошелёк, инвентарь и атомарную покупку с защитой от повторного списания. Уровни и награды рассчитываются по правилам БД. [Геймификация](docs/gamification.md), [профиль и магазин](docs/profile-shop-contract.md).

## 5. Запуск и проверка

Настройте `.env.local` по `.env.example`: обязательны `NEXT_PUBLIC_SUPABASE_URL` и `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`. Серверные ключи используются только сервером и не коммитятся. Подробности настройки находятся в [README](README.md#запуск-проекта).

```text
npm ci
npm run dev
npm run lint
npm run build
npm run test:database
npm run test:profile
```

Это список команд для проверки, а не подтверждение их выполнения. Локальные тестовые данные используются только в изолированных проверках. Проверка реальной отправки писем и облачных прав требует настроенной среды и тестовых аккаунтов.
