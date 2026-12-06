import { TabLink, TabsNav, type RenderTabLink } from "capsomer/react/tabs";
import { Link, useSearchString } from "../lib/router";

export interface PageTab {
  id: string;
  label: string;
}

const tabLink: RenderTabLink = ({ href, ...props }) => <Link href={href} {...props} />;

export function useTabParam(): string | null {
  return new URLSearchParams(useSearchString()).get("tab");
}

export function PageTabs({
  label,
  path,
  tabs,
  current,
  dropParams,
}: {
  label: string;
  path: string;
  tabs: ReadonlyArray<PageTab>;
  current: string;
  /** Query parameters a tab's link leaves out, for a parameter that would otherwise pin the page to one tab. */
  dropParams?: (id: string) => string[];
}) {
  const search = useSearchString();
  const hrefFor = (id: string) => {
    const qs = new URLSearchParams(search);
    if (id === tabs[0]?.id) qs.delete("tab");
    else qs.set("tab", id);
    for (const name of dropParams?.(id) ?? []) qs.delete(name);
    const q = qs.toString();
    return `${path}${q ? `?${q}` : ""}`;
  };
  return (
    <TabsNav aria-label={label} variant="line" renderLink={tabLink}>
      {tabs.map((t) => (
        <TabLink key={t.id} href={hrefFor(t.id)} current={t.id === current} data-tab={t.id}>
          {t.label}
        </TabLink>
      ))}
    </TabsNav>
  );
}
