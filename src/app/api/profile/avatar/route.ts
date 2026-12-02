import { cookies } from "next/headers";
import { handleAvatarRequest } from "@/lib/profile-avatar/handler";
import { createAvatarServices } from "@/lib/profile-avatar/server";

async function handle(request: Request) {
  // Keep Next's request-time boundary outside application error sanitization.
  await cookies();
  return handleAvatarRequest(request, createAvatarServices());
}
export { handle as GET, handle as POST, handle as DELETE };
