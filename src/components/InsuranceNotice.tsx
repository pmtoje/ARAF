import { ShieldAlert } from "lucide-react";
import { db } from "@/server/db";
import { insuranceSettings } from "@/server/domain/insurance";
import { formatKobo } from "@/server/money";

/** Told at the start of every request: the customer funds their AltBank account; the bank debits insurance after final approval. */
export async function InsuranceNotice() {
  const s = await insuranceSettings(db);
  if (!s?.enabled) return null;
  return (
    <div className="alert alert-warn" role="note" style={{ marginBottom: "var(--space-4)" }}>
      <ShieldAlert className="icon" aria-hidden="true" />
      <span>
        <strong>Insurance: ask the customer to fund their AltBank account.</strong> Takaful insurance is {s.total_bp / 100}% of the approved amount (for example, {formatKobo(Math.round((1_000_000_000 * s.total_bp) / 10_000))} on {formatKobo(1_000_000_000)}), debited from the customer&apos;s AltBank account after final approval. Tell the customer to credit their account with that amount before then so the transaction is not delayed; you will see the exact figure before you submit. Do not collect insurance any other way: any other insurance payment will be rejected.
      </span>
    </div>
  );
}
