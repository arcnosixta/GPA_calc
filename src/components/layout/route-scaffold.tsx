import Link from "next/link";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { Icon } from "@/components/ui/icon";
import { scaffoldContent, type WorkspaceScaffoldId } from "@/lib/scaffold-content";
import { siteRoutes } from "@/lib/site-routes";

export function RouteScaffold({ page }: { page: WorkspaceScaffoldId }) {
  const route = siteRoutes[page];
  const content = scaffoldContent[page];

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader eyebrow="Учебное пространство" title={route.title} description={route.summary}
        action={<Badge variant="outline">В разработке</Badge>} />
      <div className="grid items-start gap-6 lg:grid-cols-3">
        <Card className="min-w-0 space-y-5 lg:col-span-2">
          <h2 className="text-lg font-semibold">{content.panelTitle}</h2>
          {content.paragraphs.map((paragraph) => <p key={paragraph} className="text-sm leading-6 text-muted">{paragraph}</p>)}
          <EmptyState title={content.empty.title} description={content.empty.description} />
        </Card>
        <Card className="min-w-0">
          <h2 className="text-base font-semibold">Связанные разделы</h2>
          <nav aria-label={"Связанные разделы: " + route.title} className="mt-4 space-y-2">
            {content.links.map((id) => <Link key={id} href={siteRoutes[id].path}
              className="flex min-h-11 items-center justify-between gap-3 rounded-lg border border-border px-3 py-3 text-sm font-medium transition-colors hover:bg-surface-muted">
              <span className="min-w-0">{siteRoutes[id].title}</span>
              <Icon name="chevron" className="size-4 shrink-0" />
            </Link>)}
          </nav>
        </Card>
      </div>
    </div>
  );
}
