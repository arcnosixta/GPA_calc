import type { QuizMatch } from "@/lib/data/gamification";

export type ServerClock = { earliestOffset: number; latestOffset: number };

export function serverClock(serverNow: string, requestedAt: number, receivedAt: number): ServerClock {
  const server = Date.parse(serverNow);
  return { earliestOffset: server - receivedAt, latestOffset: server - requestedAt };
}

export function roundClock(match: QuizMatch, clock: ServerClock, now: number) {
  const starts = Date.parse(match.round_starts_at ?? "");
  const ends = Date.parse(match.round_ends_at ?? "");
  const earliestNow = now + clock.earliestOffset;
  const latestNow = now + clock.latestOffset;
  const valid = Number.isFinite(starts) && Number.isFinite(ends) && ends > starts;
  return {
    startsIn: valid ? Math.max(0, Math.ceil((starts - earliestNow) / 1000)) : 0,
    remaining: valid ? Math.max(0, Math.ceil((ends - latestNow) / 1000)) : 0,
    canAnswer: valid && match.status === "active" && earliestNow >= starts && latestNow < ends,
  };
}
