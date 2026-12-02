import type { Metadata } from "next";
import { PublicProfile } from "@/components/profile/public-profile";

export const metadata: Metadata = { title: "Профиль участника" };
export default async function Page({ params }: { params: Promise<{ userId: string }> }) {
  const { userId } = await params;
  return <PublicProfile key={userId} userId={userId}/>;
}
