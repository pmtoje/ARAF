import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowRight, FileText, FileWarning, GitBranch, Landmark, Lock, Percent, Settings2, ShieldCheck, Timer } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { wakeelboostAccess } from "@/server/wakeelboost/views";
import { PageHeader } from "@/components/PageHeader";

export const metadata = { title: "WakeelBoost settings" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;
const ITEMS = [
  {
    title: "General settings",
    text: "Eligibility, origination roles and the WakeelBoost product profile.",
    href: "/admin/product-settings/WAKEELBOOST",
    link: "Open product settings",
    Icon: Settings2,
  },
  {
    title: "Financing and pricing",
    text: "Mark-ups, tenor and the versioned pricing in force for WakeelBoost.",
    href: "/admin/pricing",
    link: "Open pricing",
    Icon: Percent,
  },
  {
    title: "Approval workflow",
    text: "Approval stages, credit authority and the published workflow version.",
    href: "/admin/workflows/WAKEELBOOST",
    link: "Open approval workflow",
    Icon: GitBranch,
  },
  {
    title: "Closing checklist",
    text: "The documents and confirmations the closing pack requires.",
    href: "/admin/closing-checklists",
    link: "Open closing checklists",
    Icon: FileText,
  },
  {
    title: "Concurrence bouquet",
    text: "Divisional Head bouquet governance for material exceptions.",
    href: "/admin/bouquet-settings",
    link: "Open bouquet settings",
    Icon: Landmark,
  },
  {
    title: "Offer templates",
    text: "Offer letter templates used for WakeelBoost offer packs.",
    href: "/admin/templates",
    link: "Open offer templates",
    Icon: FileText,
  },
  {
    title: "SeedFi credit policy",
    text: "Seed Score bands shared by WakeelBoost and the other products, with the credit-check result the workflow uses.",
    href: "/altphones/manage",
    link: "Open credit policy",
    Icon: ShieldCheck,
  },
  {
    title: "Credit score exceptions",
    text: "Requests submitted with a reason after a low SeedFi score.",
    href: "/reports/credit-exceptions",
    link: "Open credit exceptions",
    Icon: FileWarning,
  },
  {
    title: "Service targets",
    text: "How long each stage may wait before it is reported as overdue.",
    href: "/admin/service-targets",
    link: "Open service targets",
    Icon: Timer,
  },
];

export default async function WakeelboostSettings() {
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.settings) redirect("/forbidden");

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="Settings"
        intro="WakeelBoost uses the platform's existing, versioned configuration. Changes stay in those screens: this page only gathers them in one place. Pricing, workflow and checklist changes are versioned and audited."
      />
      <div className="grid-2">
        {ITEMS.map(({ title, text, href, link, Icon }) => (
          <section key={href} className="card" aria-labelledby={`h-${title.replace(/\s+/g, "-").toLowerCase()}`}>
            <h2 id={`h-${title.replace(/\s+/g, "-").toLowerCase()}`}>
              <Icon {...ic} /> {title}
            </h2>
            <p className="small muted">{text}</p>
            <Link className="btn btn-sm" href={href}>
              {link} <ArrowRight {...ic} />
            </Link>
          </section>
        ))}
        <section className="card" aria-labelledby="h-fixed">
          <h2 id="h-fixed">
            <Lock {...ic} /> Fixed controls
          </h2>
          <p className="small muted">
            Business-owner eligibility, segregation of duties, no self-approval and the approval verification checklist are mandatory for WakeelBoost and cannot be switched off.
          </p>
        </section>
      </div>
    </>
  );
}
