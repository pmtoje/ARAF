import Link from "next/link";
import { redirect } from "next/navigation";
import { BadgeCheck, CalendarClock, Landmark, Store } from "lucide-react";
import { requireUser } from "../../../_lib/auth";
import { db } from "@/server/db";
import { bookedRequests } from "@/server/domain/views";
import { formatKobo } from "@/server/money";
import { formatDateOnly, formatLagos } from "@/server/time";
import { PageHeader } from "@/components/PageHeader";
import { StatTile, TileRow } from "@/components/ui/Tiles";
import { wakeelboostAccess, WB_WORKFLOW } from "@/server/wakeelboost/views";

export const metadata = { title: "WakeelBoost booked requests" };
export const dynamic = "force-dynamic";

const ic = { className: "icon", "aria-hidden": true } as const;

export default async function WakeelboostBooked() {
  const { session } = await requireUser();
  const access = await wakeelboostAccess(db, session.staffId);
  if (!access.any) redirect("/forbidden");
  const rows = await bookedRequests(db, { workflow: WB_WORKFLOW, initiatorId: access.oversight ? null : session.staffId });
  const disbursed = rows.reduce((sum: number, r: { disbursed_kobo: string | null }) => sum + Number(r.disbursed_kobo ?? 0), 0);
  const pendingVendor = rows.filter((r: { vendor_confirmed_at: Date | null }) => !r.vendor_confirmed_at).length;
  const closed = rows.filter((r: { status: string }) => r.status === "CLOSED").length;

  return (
    <>
      <PageHeader
        eyebrow="WakeelBoost"
        title="Booked requests"
        intro={access.oversight ? "Every disbursed WakeelBoost facility, with repayment dates and vendor confirmation." : "WakeelBoost facilities you initiated that have been disbursed, with repayment dates."}
      />
      <TileRow label="Booked figures">
        <StatTile tone="blue" icon={<Landmark {...ic} />} label="Bookings" value={rows.length} hint={`${closed} closed`} />
        <StatTile tone="green" icon={<BadgeCheck {...ic} />} label="Disbursed" value={formatKobo(disbursed)} hint="Recorded postings" privateValue />
        <StatTile tone="yellow" icon={<Store {...ic} />} label="Vendor confirmation pending" value={pendingVendor} hint={pendingVendor ? "Follow up with the vendor" : "All confirmed"} />
        <StatTile tone="violet" icon={<CalendarClock {...ic} />} label="With repayment prompts" value={rows.filter((r: { repayment_prompts_active_at: Date | null }) => r.repayment_prompts_active_at).length} />
      </TileRow>

      <div className="card" style={{ marginTop: "var(--space-4)" }}>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Customer</th>
                <th scope="col">Initiator</th>
                <th scope="col" className="num">Disbursed</th>
                <th scope="col">Disbursed on</th>
                <th scope="col">Status</th>
                <th scope="col">Vendor confirmation</th>
                <th scope="col">Repayment schedule</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="muted">
                    No WakeelBoost facilities have been booked in this scope yet.
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link className="mono" href={`/requests/${r.id}`}>
                        {r.ref}
                      </Link>
                      <div className="small muted">{r.transaction_ref}</div>
                    </td>
                    <td>{r.customer_name ?? "—"}</td>
                    <td className="small">{r.owner_name ?? "—"}</td>
                    <td className="num" data-private="">
                      {formatKobo(r.disbursed_kobo)}
                    </td>
                    <td className="small">{formatDateOnly(r.disbursed_on)}</td>
                    <td className="small">{r.status.replace(/_/g, " ")}</td>
                    <td className="small">{r.vendor_confirmed_at ? `Confirmed ${formatLagos(r.vendor_confirmed_at)}` : <span className="pill pill-yellow">Pending</span>}</td>
                    <td className="small">
                      {Array.isArray(r.schedule) && r.schedule.length ? (
                        <span>
                          {r.schedule.length} instalments · {formatKobo(r.schedule.reduce((s: number, i: { amount: string }) => s + Number(i.amount), 0))}
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      <Link className="btn btn-sm" href={`/requests/${r.id}`}>
                        Open
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
