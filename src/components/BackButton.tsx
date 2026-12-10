"use client";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";

/**
 * A back arrow in the top bar, shown only where a page sits below a list (a request, a ticket, a settings page...).
 * It returns to where the user came from inside ARAF; opened from a link or a new tab, it goes to the parent list.
 */
const ROUTES: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^\/requests\/([^/]+)\/(edit|sign\/[^/]+)$/, (m) => `/requests/${m[1]}`],
  [/^\/requests\/new\/[^/]+$/, () => "/requests/new"],
  [/^\/requests\/(?!new$|approved$)[^/]+$/, () => "/queue"],
  [/^\/altphones\/applications\/([^/]+)\/receipt$/, (m) => `/altphones/applications/${m[1]}`],
  [/^\/altphones\/applications\/[^/]+$/, () => "/altphones/sales"],
  [/^\/altphones\/migration\/[^/]+$/, () => "/altphones/migration"],
  [/^\/bouquets\/[^/]+$/, () => "/bouquets"],
  [/^\/crm\/tickets\/[^/]+$/, () => "/crm/tickets"],
  [/^\/disbursements\/[^/]+$/, () => "/disbursements"],
  [/^\/invoice-confirmation\/[^/]+$/, () => "/invoice-confirmation"],
  [/^\/pay-with-araf\/[^/]+$/, () => "/pay-with-araf"],
  [/^\/staff-request\/[^/]+$/, () => "/staff-request"],
  [/^\/admin\/incidents\/[^/]+$/, () => "/admin/incidents"],
  [/^\/admin\/salary-register\/(imports\/[^/]+|repayments)$/, () => "/admin/salary-register"],
  [/^\/admin\/staff\/[^/]+$/, () => "/admin/staff"],
  // Product settings and workflow studio pages carry their own "All products" link.
  [/^\/admin\/(?!product-settings\/|workflows\/)[^/]+$/, () => "/admin"],
];

export function backTarget(pathname: string, search: URLSearchParams): string | null {
  if (pathname === "/desk" && search.get("open")) return null; // the desk panel is a selection, not a page
  if (pathname === "/portfolio" && search.get("show")) return "/portfolio";
  for (const [re, to] of ROUTES) {
    const m = pathname.match(re);
    if (m) return to(m);
  }
  return null;
}

export function BackButton() {
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  const fallback = backTarget(pathname, new URLSearchParams(search.toString()));
  if (!fallback) return null;
  return (
    <button
      type="button"
      className="back-btn"
      aria-label="Go back"
      onClick={() => {
        const fromApp = typeof document !== "undefined" && document.referrer.startsWith(window.location.origin) && window.history.length > 1;
        if (fromApp) router.back();
        else router.push(fallback);
      }}
    >
      <ArrowLeft className="icon" aria-hidden="true" />
      <span className="desktop-only">Back</span>
    </button>
  );
}
