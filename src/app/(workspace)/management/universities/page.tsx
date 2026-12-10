import type { Metadata } from "next";
import { DatabaseManagement } from "@/components/management/database-management";
import { siteRoutes } from "@/lib/site-routes";

export const metadata: Metadata = { title: siteRoutes.universities.title };

export default function Page() {
  return <DatabaseManagement section="universities" />;
}
