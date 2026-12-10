import type { Metadata } from "next";
import { siteRoutes } from "@/lib/site-routes";

export const metadata: Metadata = { title: siteRoutes.dashboard.title };

export default function Page() {
  // SupabaseWorkspace renders the authenticated page with the account's study data.
  return null;
}
