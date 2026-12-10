import type { Metadata } from "next";
import { siteRoutes } from "@/lib/site-routes";

export const metadata: Metadata = { title: siteRoutes.profile.title };

export default function Page() {
  // SupabaseWorkspace renders the authenticated account profile.
  return null;
}
