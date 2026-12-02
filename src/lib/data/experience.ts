import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/lib/database.types";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { SessionExpiredError } from "./errors";

export type ExperienceMilestone = {
  milestone_key: string;
  threshold: number;
  xp: number;
  awarded_at: string | null;
};

export type ExperienceSummary = {
  basis: "weekly_v1";
  academic_year: string;
  term: 1 | 2;
  week: number | null;
  user_id: string;
  total_xp: number;
  quiz_xp: number;
  gpa_xp: number;
  current_gpa: number | null;
  graded_credits: number;
  milestones: ExperienceMilestone[];
};

// Kural regenerates the shared Database type after the cloud migration.
type ExperienceDatabase = Database & {
  public: Database["public"] & {
    Functions: Database["public"]["Functions"] & {
      experience_summary: { Args: Record<string, never>; Returns: Json };
    };
  };
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function gradePointAverage(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 4;
}

function milestone(value: unknown): value is ExperienceMilestone {
  return record(value) && typeof value.milestone_key === "string" && value.milestone_key.length > 0 &&
    gradePointAverage(value.threshold) && value.threshold > 0 &&
    nonnegativeInteger(value.xp) && value.xp > 0 &&
    (value.awarded_at === null || (typeof value.awarded_at === "string" && Number.isFinite(Date.parse(value.awarded_at))));
}

function parseSummary(value: unknown, expectedUserId: string): ExperienceSummary {
  if (record(value) && typeof value.user_id === "string" && value.user_id !== expectedUserId) {
    throw new SessionExpiredError();
  }
  if (!record(value) || value.user_id !== expectedUserId || value.basis !== "weekly_v1" ||
    typeof value.academic_year !== "string" || !/^\d{4}-\d{4}$/.test(value.academic_year) ||
    Number(value.academic_year.slice(5)) !== Number(value.academic_year.slice(0, 4)) + 1 ||
    (value.term !== 1 && value.term !== 2) || !nonnegativeInteger(value.total_xp) ||
    !nonnegativeInteger(value.quiz_xp) || !nonnegativeInteger(value.gpa_xp) || value.gpa_xp > 500 ||
    value.total_xp !== value.quiz_xp + value.gpa_xp || !nonnegativeInteger(value.graded_credits) ||
    (value.graded_credits === 0 ? value.current_gpa !== null || value.week !== null :
      !gradePointAverage(value.current_gpa) || !nonnegativeInteger(value.week) || value.week < 1 || value.week > 16) ||
    !Array.isArray(value.milestones) || value.milestones.length !== 4 || !value.milestones.every(milestone)) {
    throw new Error("Unexpected experience response");
  }
  const milestones = value.milestones;
  if (new Set(milestones.map(({ milestone_key }) => milestone_key)).size !== milestones.length ||
    milestones.some((item, index) => index > 0 && item.threshold <= milestones[index - 1].threshold) ||
    milestones.reduce((total, item) => total + (item.awarded_at === null ? 0 : item.xp), 0) !== value.gpa_xp) {
    throw new Error("Unexpected experience response");
  }
  return value as ExperienceSummary;
}

export async function readExperienceSummary(expectedUserId: string, signal?: AbortSignal): Promise<ExperienceSummary> {
  signal?.throwIfAborted();
  const client = createBrowserSupabaseClient() as SupabaseClient<ExperienceDatabase>;
  let request = client.rpc("experience_summary");
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  signal?.throwIfAborted();
  return parseSummary(result.data, expectedUserId);
}
