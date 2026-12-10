import { Suspense, type ReactNode } from "react";
import { SupabaseWorkspace } from "@/components/student/supabase-workspace";

export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<main className="mx-auto max-w-lg p-6"><p role="status">Загружаем учебное пространство…</p></main>}>
      <SupabaseWorkspace>{children}</SupabaseWorkspace>
    </Suspense>
  );
}
