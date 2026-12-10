# ScholarPath: общий договор по интерфейсу

Приложение использует Supabase Auth и PostgreSQL. Пользовательские состояния должны различать загрузку, отсутствие входа, пустые данные, ошибки и подтверждённое сохранение. Карта кода находится в [техническом описании](../TZ.md).

## Единый стиль

- Белый с чёрным; нейтральные серые оттенки. Цветные акценты, градиенты и цветные статусы не используем.
- Интерфейс и пояснения для пользователя — на русском.
- Системный шрифт sans, без внешних шрифтов и загрузок.
- Карточки: `rounded-xl` (12 px); поля и кнопки: `rounded-lg` (8 px).
- Контейнер: `max-w-6xl`. Основные интервалы: `gap-4`, `gap-6`; внутренние отступы: 4, 6 или 8 по шкале Tailwind.
- Общие компоненты отвечают за базовые состояния, границы, скругления и фокус. Для компоновки страниц используйте обычные utility-классы Tailwind.

| Класс | Значение |
| --- | --- |
| `bg-background` | `#fafafa` |
| `bg-surface` | `#ffffff` |
| `bg-surface-muted` | `#f4f4f5` |
| `text-foreground` | `#18181b` |
| `text-muted` | `#62626b` |
| `border-border` | `#e4e4e7` |
| `bg-primary` | `#18181b` |
| `text-primary-foreground` | `#ffffff` |

Остальные классы — стандартные чёрно-бело-серые utility-классы Tailwind. Не вводите собственную глобальную палитру или конкурирующие стили компонентов.

## Оболочки и маршруты

- `src/app/layout.tsx` подключает глобальные стили, метаданные и русский язык.
- `src/app/(auth)/layout.tsx` подключает оболочку страниц аккаунта; формы используют `SupabaseAuthForm`.
- `src/app/(workspace)/layout.tsx` подключает `SupabaseWorkspace`, который загружает аккаунт и данные и выбирает личный учебный экран.
- `WorkspaceShell` содержит общую навигацию; `src/lib/site-routes.ts` задаёт адреса и правила показа разделов.
- Каталог использует `DatabaseManagement`, игровые разделы — `GamificationWorkspace`.

Названия групп `(workspace)` и `(auth)` в URL не входят. Не создавайте одинаковые маршруты внутри и вне групп. Рабочие страницы возвращают содержимое; общие меню и оболочки не дублируются. Серверные ограничения и RLS действуют независимо от видимости ссылок.

## Общие компоненты

Экспорты из `@/components/ui`:

| Экспорт | Точный интерфейс |
| --- | --- |
| `Button` | Нативные props элемента `button` + `variant?: 'primary' \| 'secondary' \| 'ghost'`. По умолчанию `type="button"`. Для отправки формы явно укажите `type="submit"`. |
| `buttonStyles` | `buttonStyles(variant?: 'primary' \| 'secondary' \| 'ghost')`: классы для `className`, например на `Link` из `next/link`. |
| `Card` | Нативные props элемента `div`. |
| `Badge` | Нативные props элемента `span` + `variant?: 'default' \| 'strong' \| 'outline'`. |
| `PageHeader` | `{ eyebrow?: string; title: string; description?: string; action?: ReactNode }`. |
| `EmptyState` | `{ title: string; description: string; action?: ReactNode }`. |
| `Input` | Нативные props элемента `input`. |
| `Select` | Нативные props элемента `select`. |
| `Field` | `{ label: string; htmlFor: string; hint?: string; error?: string; children: ReactNode }`. |

У `Field` ID подсказки — `htmlFor + '-hint'`, ID ошибки — `htmlFor + '-error'`. Вызывающий код сам ставит `aria-describedby` и `aria-invalid` на `Input` или `Select`. Подключайте в `aria-describedby` только реально отображаемые подсказки и ошибки. `id` поля должен совпадать с `htmlFor`.

Пример:

```tsx
import Link from 'next/link';
import { Button, Field, Input, buttonStyles } from '@/components/ui';

<Field label="Название предмета" htmlFor="subject-title" hint="Как в учебном плане">
  <Input id="subject-title" aria-describedby="subject-title-hint" />
</Field>
<Button variant="secondary">Показать предпросмотр</Button>
<Link href="/subjects" className={buttonStyles('primary')}>Мои предметы</Link>
```

Не придумывайте дополнительные props вроде `asChild`, `size` или `loading`: в договоре их нет. Ссылку не вкладывайте в `Button` и не вкладывайте кнопку в ссылку.

Иконки экспортируются из `@/components/ui/icon`; допустимые имена задаёт `IconName` в этом модуле. Значимые кнопки и ссылки должны иметь текстовую подпись.

## Типы и расчёты

Типы схемы находятся в `src/lib/database.types.ts`, вспомогательные типы — в `src/lib/database.ts` и `src/lib/types.ts`. Операции с данными сосредоточены в `src/lib/data`. Шкала оценок и GPA экспортируются из `src/components/student/integration-adapter.ts`, недельные правила — из `src/lib/weekly-grading.ts`.

В оценках используется знак минуса `−`, например `A−`. Значения `null`, ноль, F и FX имеют разный смысл. UI не дублирует расчёт и не подменяет ответ сохранения локальным предположением. Поля с интерактивностью и браузерные события размещаются в клиентских компонентах.

## Совместная работа

Распределение ответственности указано в README, рабочие контракты — в документах по БД, профилю, магазину и учебным целям. Начинайте от согласованного SHA и сохраняйте чужие изменения. Проверяйте затронутые сценарии, lint и сборку; передавайте результаты проверки с точным SHA. [Порядок работы команды](team-start.md).

## Референсы Tailwind

- [Sidebar Layouts](https://tailwindcss.com/plus/ui-blocks/application-ui/application-shells/sidebar): боковая навигация на компьютере, компактная шапка и раскрываемое меню на телефоне.
- [Stats](https://tailwindcss.com/plus/ui-blocks/application-ui/data-display/stats): число результата крупнее пояснения, GPA и показатели кредитов разделены по смыслу.
- [Form Layouts](https://tailwindcss.com/plus/ui-blocks/application-ui/forms/form-layouts): подпись над полем, подсказка под полем, ясные группы данных.
- [Theme variables](https://tailwindcss.com/docs/theme) и [Responsive design](https://tailwindcss.com/docs/responsive-design): общие токены и адаптивность.

Композиция ScholarPath реализована собственными компонентами. Для адаптивного скрытия компонента с собственным display используйте обёртку; не пытайтесь переопределить его конфликтующими классами `hidden` и `inline-flex` на одном элементе.
