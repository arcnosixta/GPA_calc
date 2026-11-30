# Геймификация ScholarPath

Текущий этап: два рейтинга, красное достижение GPA 4.0 и онлайн-викторина для двух игроков. Магазин за coin — следующий этап.

## Правила

- Общий GPA считается PostgreSQL по фактическим сохранённым оценкам и кредитам всех завершённых предметов. Прогнозы не участвуют. Эти оценки вводят пользователи; интеграции с официальными ведомостями пока нет.
- Второй рейтинг показывает положительный рост GPA за последние 30 дней. История начинается с подключения функции; прошлые значения не выдумываются. При отсутствии двух наблюдений рост ещё неизвестен.
- Участие в рейтингах добровольное. Публикуются имя, группа, вуз и агрегированный GPA; email и оценки отдельных предметов остаются закрытыми.
- Красное достижение выдаётся при точном GPA 4 и наличии оценённых кредитов. Округлённое отображение 4.00 само по себе не даёт достижения. При изменении GPA достижение отражает текущее состояние.
- В викторине два разных вошедших пользователя отвечают на 10 вопросов. За первый правильный ответ в раунде — одно очко. У каждого одна попытка на вопрос; время и порядок определяет сервер. Перед каждым раундом — 3 секунды подготовки, на ответ — 20 секунд. При ошибках обоих или истечении времени раунд завершается без очка.
- За завершённый матч победитель получает 30 coin / 50 XP, второй участник 10 coin / 20 XP. При ничьей — по 20 coin / 30 XP. Прерванные матчи не начисляют награды. Каждая награда начисляется ровно один раз сервером.
- Онлайн определяется серверным heartbeat. Отключившийся участник не остаётся в очереди навсегда. Ответы, верные варианты, награды и кошелёк нельзя изменять клиентским UPDATE.

## Контракт RPC

Все функции доступны только authenticated, определяют пользователя через `auth.uid()`. Публичные функции — SECURITY INVOKER, внутренние проверенные функции — в private с фиксированным search_path. Ответы JSON, без ключей и email.

`gamification_home()` и `gamification_set_ranking(p_enabled boolean)`:

```ts
type RankingRow = {
  rank: number; user_id: string; display_name: string;
  group_name: string | null; university_name: string | null;
  gpa: number; graded_credits: number; perfect_gpa: boolean;
  growth: number | null; baseline_gpa: number | null;
};
type GamificationHome = {
  period_days: 30;
  me: {
    user_id: string; display_name: string; ranking_enabled: boolean;
    gpa: number | null; graded_credits: number; perfect_gpa: boolean;
    growth: number | null; baseline_gpa: number | null; history_started_at: string | null;
  };
  rankings: { gpa: RankingRow[]; growth: RankingRow[] };
};
```

`quiz_state()`, `quiz_join()`, `quiz_leave()`, `quiz_answer(p_match_id uuid, p_round integer, p_choice integer)` возвращают одинаковую структуру:

```ts
type QuizPlayer = { id: string; name: string; score: number };
type QuizState = {
  server_now: string; online_count: number;
  wallet: { coins: number; xp: number };
  match: null | {
    id: string; status: 'waiting' | 'active' | 'finished' | 'abandoned';
    player1: QuizPlayer; player2: QuizPlayer | null;
    round_number: number; rounds_total: 10;
    question: null | { prompt: string; options: string[] };
    round_starts_at: string | null; round_ends_at: string | null;
    my_answered: boolean; winner_id: string | null;
    reward: null | { coins: number; xp: number };
  };
};
```

`p_choice` — индекс варианта 0–3. Клиент опрашивает состояние во время игры; засчитывается первая правильная транзакция PostgreSQL. Время клиента не участвует в решении, начисление защищено от повторного запроса и параллельного завершения матча.
