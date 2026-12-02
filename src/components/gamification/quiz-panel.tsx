"use client";

import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card } from "@/components/ui";
import type { QuizMatch } from "@/lib/data/gamification";
import { roundClock } from "./quiz-clock";
import { useQuizState } from "./use-quiz-state";

export function QuizPanel({ userId, onWalletChange, onWalletReady }: {
  userId: string; onWalletChange?: () => void; onWalletReady?: () => void;
}) {
  const { snapshot, error, busy, request } = useQuizState();
  const [now, setNow] = useState(Date.now);
  const [choice, setChoice] = useState<{ round: string; index: number } | null>(null);
  const [failedAnswer, setFailedAnswer] = useState<{ round: string; version: number } | null>(null);
  const answerPending = useRef(false);
  const [sendingAnswer, setSendingAnswer] = useState(false);
  const match = snapshot?.state.match;
  const active = match?.status === "active";
  const coins = snapshot?.state.wallet.coins;
  const xp = snapshot?.state.wallet.xp;
  const lastWallet = useRef<{ coins: number; xp: number } | null>(null);

  useEffect(() => {
    if (coins === undefined || xp === undefined) return;
    const previous = lastWallet.current;
    lastWallet.current = { coins, xp };
    // The first heartbeat can finish a duel before the card's first read settles.
    if (!previous) onWalletReady?.();
    else if (previous.coins !== coins || previous.xp !== xp) onWalletChange?.();
  }, [coins, xp, onWalletChange, onWalletReady]);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, [active]);

  async function answer(index: number, answeredAt: number) {
    if (!snapshot || !match || busy || answerPending.current || match.my_answered ||
      !roundClock(match, snapshot.clock, answeredAt).canAnswer) return;
    const key = `${match.id}:${match.round_number}`;
    if (failedAnswer?.round === key && failedAnswer.version === snapshot.version) return;
    answerPending.current = true;
    setSendingAnswer(true);
    setChoice({ round: key, index });
    const result = await request({ kind: "answer", matchId: match.id, round: match.round_number, choice: index });
    if (!result.ok) setFailedAnswer({ round: key, version: result.version });
    answerPending.current = false;
    setSendingAnswer(false);
  }

  const timing = snapshot && match ? roundClock(match, snapshot.clock, now) : null;
  const roundKey = match ? `${match.id}:${match.round_number}` : "";
  const uncertainAnswer = failedAnswer?.round === roundKey && failedAnswer.version === snapshot?.version;
  const canAnswer = Boolean(timing?.canAnswer && !busy && !sendingAnswer && !match?.my_answered && !uncertainAnswer);

  return <section id="quiz" aria-labelledby="quiz-title" className="scroll-mt-6 space-y-5">
    <div>
      <h2 id="quiz-title" className="text-2xl font-semibold tracking-tight">Онлайн-дуэль</h2>
      <p className="mt-2 max-w-3xl text-sm leading-6 text-muted">Два игрока, 10 вопросов, по 20 секунд на раунд. Первому правильному ответу сервер присуждает одно очко. У каждого одна попытка на вопрос.</p>
    </div>
    {snapshot && <div className="grid gap-4 sm:grid-cols-2">
      <Card><p className="text-sm text-muted">Монеты</p><p className="mt-2 text-2xl font-semibold tabular-nums">{snapshot.state.wallet.coins} coin</p></Card>
      <Card><p className="text-sm text-muted">Сейчас онлайн</p><p className="mt-2 text-2xl font-semibold tabular-nums">{snapshot.state.online_count}</p></Card>
    </div>}
    {error && <div className="space-y-3 rounded-xl border border-border p-4">
      <p role="alert" className="text-sm leading-6">{error}</p>
      <Button variant="secondary" disabled={busy} onClick={() => { void request({ kind: "state" }); }}>Обновить состояние</Button>
    </div>}
    {!snapshot ? <p role="status" className="text-sm text-muted">Загружаем игровое пространство…</p> : <Card className="space-y-6">
      {!match && <>
        <h3 className="text-lg font-semibold">Готовы к сопернику?</h3>
        <p className="max-w-2xl text-sm leading-6 text-muted">Нажмите кнопку, чтобы встать в очередь. Матч начнётся, когда подключится другой участник.</p>
        <Button disabled={busy} onClick={() => { void request({ kind: "join" }); }}>{busy ? "Подключаемся…" : "Найти соперника"}</Button>
      </>}
      {match?.status === "waiting" && <>
        <Badge variant="outline">В очереди</Badge>
        <h3 className="text-lg font-semibold">Ждём второго игрока</h3>
        <p role="status" className="text-sm leading-6 text-muted">Оставьте страницу открытой. Начало дуэли появится здесь автоматически.</p>
        <Button variant="secondary" disabled={busy} onClick={() => { void request({ kind: "leave" }); }}>Отменить поиск</Button>
      </>}
      {match && match.status !== "waiting" && <Scoreboard match={match} userId={userId} />}
      {match?.status === "active" && <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Badge variant="outline">Раунд {match.round_number} из {match.rounds_total}</Badge>
          <p className="font-semibold tabular-nums" aria-label={timing?.startsIn ? "До начала раунда" : "Осталось времени"}>
            {timing?.startsIn ? `Старт через ${timing.startsIn} с` : `${timing?.remaining ?? 0} с`}
          </p>
        </div>
        {match.question ? <fieldset disabled={!canAnswer} className="min-w-0 space-y-4">
          <legend className="mb-4 text-lg font-semibold leading-7">{match.question.prompt}</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            {match.question.options.map((option, index) => <Button key={index} variant="secondary"
              className="min-h-14 justify-start whitespace-normal text-left leading-6"
              aria-pressed={choice?.round === roundKey && choice.index === index}
              onClick={() => { void answer(index, Date.now()); }}>
              <span aria-hidden="true" className="shrink-0 text-muted">{index + 1}.</span><span className="break-words">{option}</span>
            </Button>)}
          </div>
        </fieldset> : <p role="status">Получаем вопрос раунда…</p>}
        <p role="status" className="text-sm leading-6 text-muted">
          {sendingAnswer ? "Проверяем ответ на сервере…" : match.my_answered ? "Ответ принят. Ждём завершения раунда."
            : uncertainAnswer ? "Проверяем, принят ли ответ. Обновите состояние перед новой попыткой."
              : timing?.startsIn ? "Варианты станут доступны после начала раунда."
                : !timing?.remaining ? "Время истекло. Ждём следующий раунд от сервера." : "Выберите один вариант ответа."}
        </p>
        <div className="border-t border-border pt-4">
          <p className="mb-3 text-xs leading-5 text-muted">Прерванная дуэль завершится без награды.</p>
          <Button variant="ghost" disabled={busy} onClick={() => { void request({ kind: "leave" }); }}>Прервать дуэль</Button>
        </div>
      </>}
      {match?.status === "finished" && <>
        <h3 className="text-xl font-semibold">{match.winner_id === null ? "Ничья" : match.winner_id === userId ? "Вы победили!" : "Дуэль завершена"}</h3>
        {match.winner_id && <p className="text-sm leading-6">Победитель — {match.player1.id === match.winner_id ? match.player1.name : match.player2?.name}.</p>}
        {match.reward ? <p role="status" className="rounded-lg bg-surface-muted p-4 font-semibold">Начислено {match.reward.coins} coin и {match.reward.xp} XP</p>
          : <p role="status" className="text-sm text-muted">Сервер подтверждает результат и награду.</p>}
        <Button disabled={busy} onClick={() => { void request({ kind: "join" }); }}>Найти нового соперника</Button>
      </>}
      {match?.status === "abandoned" && <>
        <h3 className="text-lg font-semibold">Дуэль прервана</h3>
        <p className="text-sm leading-6 text-muted">Один из участников вышел или потерял соединение. Награда за этот матч не начисляется.</p>
        <Button disabled={busy} onClick={() => { void request({ kind: "join" }); }}>Найти соперника</Button>
      </>}
      <p className="border-t border-border pt-4 text-xs leading-5 text-muted">За завершённый матч победитель получает 30 coin и 50 XP, второй игрок — 10 coin и 20 XP. При ничьей — по 20 coin и 30 XP. Итоговые начисления определяет сервер.</p>
    </Card>}
  </section>;
}

function Scoreboard({ match, userId }: { match: QuizMatch; userId: string }) {
  return <div className="grid gap-3 sm:grid-cols-2" aria-label="Текущий счёт дуэли">
    {[match.player1, match.player2].map((player, index) => <div key={player?.id ?? index} className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border p-4">
      <div className="min-w-0"><p className="break-words font-semibold">{player?.name ?? "Ожидаем игрока"}</p>{player?.id === userId && <Badge className="mt-2">Вы</Badge>}</div>
      <span className="text-2xl font-semibold tabular-nums"><span className="sr-only">Очков </span>{player?.score ?? 0}</span>
    </div>)}
  </div>;
}
