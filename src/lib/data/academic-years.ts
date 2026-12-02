import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { SessionExpiredError } from "./errors";
import { requireUser } from "./profile";

export type AcademicYear = { id: string; label: string; starts_on: string; ends_on: string };

// Local declaration keeps this adapter compilable until the integrator generates
// the shared Database type from the applied academic-year migration.
type AcademicYearDatabase = Database & {
  public: Database["public"] & {
    Tables: Database["public"]["Tables"] & {
      academic_years: { Row: AcademicYear; Insert: never; Update: never; Relationships: [] };
    };
  };
};

export async function readAcademicYears(signal?: AbortSignal): Promise<AcademicYear[]> {
  const { client, user } = await requireUser();
  signal?.throwIfAborted();
  let request = (client as SupabaseClient<AcademicYearDatabase>).from("academic_years")
    .select("id,label,starts_on,ends_on").order("starts_on", { ascending: false });
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  if (!result.data || !result.data.every((year) =>
    /^\d{4}-\d{4}$/.test(year.id) && year.label.trim().length > 0 &&
    /^\d{4}-\d{2}-\d{2}$/.test(year.starts_on) && /^\d{4}-\d{2}-\d{2}$/.test(year.ends_on) &&
    year.starts_on <= year.ends_on)) throw new Error("Academic years unavailable");
  const current = await requireUser();
  if (current.user.id !== user.id) throw new SessionExpiredError();
  signal?.throwIfAborted();
  return result.data;
}
