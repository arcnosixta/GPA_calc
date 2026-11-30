"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { answerQuiz, joinQuiz, leaveQuiz, readQuizState, type QuizState } from "@/lib/data/gamification";
import { dataErrorMessage } from "@/lib/data/errors";
import { serverClock, type ServerClock } from "./quiz-clock";

export type QuizAction = { kind: "state" | "join" | "leave" } |
  { kind: "answer"; matchId: string; round: number; choice: number };
export type QuizSnapshot = { state: QuizState; clock: ServerClock; version: number };

export function useQuizState() {
  const [snapshot, setSnapshot] = useState<QuizSnapshot | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const current = useRef<QuizSnapshot | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const manualPending = useRef(false);
  const schedule = useRef<() => void>(() => {});

  const request = useCallback(async (action: QuizAction) => {
    const manual = action.kind !== "state";
    if (!mounted.current || (manual ? manualPending.current : Boolean(inFlight.current || manualPending.current))) {
      return { ok: false, version: current.current?.version ?? 0 };
    }
    if (manual) { manualPending.current = true; setBusy(true); }
    if (inFlight.current) await inFlight.current;
    if (!mounted.current) { manualPending.current = false; return { ok: false, version: 0 }; }
    const abort = new AbortController();
    controller.current = abort;
    let ok = false;
    const work = (async () => {
      const sentAt = Date.now();
      try {
        let state: QuizState;
        if (action.kind === "join") state = await joinQuiz(abort.signal);
        else if (action.kind === "leave") state = await leaveQuiz(abort.signal);
        else if (action.kind === "answer") state = await answerQuiz(action.matchId, action.round, action.choice, abort.signal);
        else state = await readQuizState(abort.signal);
        if (!mounted.current || abort.signal.aborted) return;
        const next = { state, clock: serverClock(state.server_now, sentAt, Date.now()), version: (current.current?.version ?? 0) + 1 };
        current.current = next;
        setSnapshot(next);
        setError("");
        ok = true;
      } catch (cause) {
        if (mounted.current && !abort.signal.aborted) setError(dataErrorMessage(cause));
      }
    })();
    inFlight.current = work;
    await work;
    if (inFlight.current === work) { inFlight.current = null; controller.current = null; }
    if (manual) { manualPending.current = false; if (mounted.current) setBusy(false); }
    schedule.current();
    return { ok, version: current.current?.version ?? 0 };
  }, []);

  useEffect(() => {
    mounted.current = true;
    let timer: ReturnType<typeof setTimeout>;
    schedule.current = () => {
      clearTimeout(timer);
      if (!mounted.current || document.hidden || manualPending.current) return;
      const delay = current.current?.state.match?.status === "active" ? 1000 : 5000;
      timer = setTimeout(() => { void request({ kind: "state" }); }, delay);
    };
    const visibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void request({ kind: "state" });
    };
    document.addEventListener("visibilitychange", visibility);
    if (!document.hidden) timer = setTimeout(() => { void request({ kind: "state" }); }, 0);
    return () => {
      mounted.current = false;
      clearTimeout(timer);
      schedule.current = () => {};
      document.removeEventListener("visibilitychange", visibility);
      controller.current?.abort();
    };
  }, [request]);

  return { snapshot, error, busy, request };
}
