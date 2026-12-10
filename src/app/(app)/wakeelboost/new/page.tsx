import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { ROLE_LABELS } from "@/server/domain/roles";
import { originationProduct } from "@/lib/origination-products";
import { staffAttribution } from "@/server/domain/booking-directory";
import { PageHeader } from "@/components/PageHeader";
import { InsuranceNotice } from "@/components/InsuranceNotice";
import { NewRequestForm } from "../../requests/new/NewRequestForm";
import { availability, initiatorRolesFor, originationSettings } from "../../requests/new/catalogue";
import { wakeelboostAccess } from "@/server/wakeelboost/views";

export const metadata = { title: "New WakeelBoost request" };
export const dynamic = "force-dynamic";

export default async function NewWakeelboostRequest() {
  const { roles, session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const p = originationProduct("WAKEELBOOST");
  if (!p) redirect("/wakeelboost");
  const settings = await originationSettings(db);
  const mine = initiatorRolesFor(p, roles, settings[p.code]);
  const back = (
    <Link href="/wakeelboost" className="btn btn-ghost btn-sm" style={{ marginBottom: "var(--space-3)" }}>
      <ArrowLeft className="icon" aria-hidden="true" /> WakeelBoost overview
    </Link>
  );
  if (!mine.length) {
    return (
      <>
        {back}
        <PageHeader eyebrow="WakeelBoost" title="New request" intro="Merchant stock financing." />
        <div className="card">
          <p style={{ margin: 0 }}>
            You do not hold a role that can initiate WakeelBoost. Contact a Super Admin or the product owner. <Link href="/wakeelboost/requests">View WakeelBoost requests</Link>.
          </p>
        </div>
      </>
    );
  }
  const a = await availability(db, p, roles, new Date());
  if (a.status !== "OPEN") {
    return (
      <>
        {back}
        <PageHeader eyebrow="WakeelBoost" title="New request" intro="Merchant stock financing." />
        <div className="card">
          <p style={{ margin: 0 }}>{a.status === "UNAVAILABLE" ? a.reason : "You do not hold a role that can initiate this product."} Contact a Super Admin or the product owner.</p>
        </div>
      </>
    );
  }
  const def = mine.includes(session.activeRole as never) ? session.activeRole! : mine[0];
  const options = mine.map((r) => ({ value: r, label: ROLE_LABELS[r] }));
  const attribution = await staffAttribution(db, session.staffId);
  return (
    <>
      {back}
      <PageHeader eyebrow="WakeelBoost" title="New request" intro="Merchant stock financing. Choose the applicant type to start the draft; it is saved on the server and can be resumed at any time." />
      <InsuranceNotice />
      <div className="card" style={{ maxWidth: 820 }}>
        <NewRequestForm roles={options} defaultRole={def} attribution={attribution} />
      </div>
    </>
  );
}
