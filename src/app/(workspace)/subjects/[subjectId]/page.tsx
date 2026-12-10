import type { Metadata } from "next";
import { siteRoutes } from "@/lib/site-routes";

export const metadata: Metadata = { title: siteRoutes.subjectDetails.title };

export default function Page() {
  // SupabaseWorkspace resolves the subject within the authenticated account's plan.
  return null;
}
