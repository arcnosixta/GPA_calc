import Link from "next/link";
import { Badge, Card, PageHeader, buttonStyles } from "@/components/ui";
import { siteRoutes } from "@/lib/site-routes";
import { SupabaseAuthForm } from "./supabase-auth-form";

type AuthPage = "login" | "register" | "logout" | "verifyEmail" | "forgotPassword" | "resetPassword";

function AuthLinks({ page }: { page: AuthPage }) {
  const linkClass = "rounded text-sm font-medium underline underline-offset-4";
  if (page === "login") {
    return <div className="flex flex-wrap gap-x-6 gap-y-3">
      <Link href={siteRoutes.register.path} className={linkClass}>Создать аккаунт</Link>
      <Link href={siteRoutes.forgotPassword.path} className={linkClass}>Забыли пароль?</Link>
    </div>;
  }
  if (page === "register") {
    return <div className="space-y-4">
      <Link href={siteRoutes.login.path} className={linkClass}>Уже есть аккаунт? Войти</Link>
      <p><Link href={siteRoutes.verifyEmail.path} className={linkClass}>Посмотреть экран подтверждения email</Link></p>
    </div>;
  }
  if (page === "verifyEmail") {
    return <div className="flex flex-wrap gap-4">
      <Link href={siteRoutes.login.path} className={buttonStyles()}>Вернуться ко входу</Link>
      <Link href={siteRoutes.register.path} className={buttonStyles("secondary")}>К регистрации</Link>
    </div>;
  }
  if (page === "forgotPassword") {
    return <div className="space-y-4">
      <Link href={siteRoutes.login.path} className={linkClass}>Вернуться ко входу</Link>
      <p><Link href={siteRoutes.resetPassword.path} className={linkClass}>Посмотреть экран нового пароля</Link></p>
    </div>;
  }
  if (page === "resetPassword") {
    return <div className="flex flex-wrap gap-x-6 gap-y-3">
      <Link href={siteRoutes.login.path} className={linkClass}>Вернуться ко входу</Link>
      <Link href={siteRoutes.forgotPassword.path} className={linkClass}>Запросить другую ссылку</Link>
    </div>;
  }
  return <div className="flex flex-wrap gap-4">
    <Link href={siteRoutes.dashboard.path} className={buttonStyles("secondary")}>Вернуться на главную</Link>
  </div>;
}

export function AuthScaffold({ page }: { page: AuthPage }) {
  const route = siteRoutes[page];
  return <>
    <PageHeader eyebrow="Аккаунт ScholarPath" title={route.title} />
    <Card className="space-y-6">
      <Badge>Личный аккаунт</Badge>
      <SupabaseAuthForm key={page} page={page} />
      <div className="border-t border-border pt-6"><AuthLinks page={page} /></div>
    </Card>
  </>;
}
