import type { Metadata } from "next";
import { siteRoutes } from "@/lib/site-routes";

export const metadata: Metadata = { title: siteRoutes.simulator.title };

export default function Page() {
  // SupabaseWorkspace calculates the forecast from saved study results.
  return null;
}
