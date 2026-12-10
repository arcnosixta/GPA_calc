import type { Metadata } from "next";
import { DatabaseManagement } from "@/components/management/database-management";

export const metadata: Metadata = { title: "Управление" };

export default function Page() {
  return <DatabaseManagement section="catalog" />;
}
