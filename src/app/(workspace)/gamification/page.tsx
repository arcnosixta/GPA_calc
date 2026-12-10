import type { Metadata } from "next";
import { GamificationWorkspace } from "@/components/gamification/gamification-workspace";

export const metadata: Metadata = { title: "Геймификация" };

export default function Page() {
  return <GamificationWorkspace />;
}
