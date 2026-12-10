import type { ReviewCheck, ReviewView } from "@/server/domain/intelligence-review";
import { formatLagos } from "@/server/time";
import { DecideExceptionForm, JustifyForm, RequestExceptionForm } from "./IntelligenceForms";

const VERDICT = {
  GO: { label: "Go", cls: "ir-go" },
  JUSTIFY: { label: "Justify", cls: "ir-justify" },
  FIX: { label: "Fix", cls: "ir-fix" },
} as const;
const DOT: Record<ReviewCheck["outcome"], string> = { GO: "ir-d-go", WARN: "ir-d-warn", FIX: "ir-d-fix", EXCEPTED: "ir-d-warn", PENDING: "ir-d-na", NOT_AVAILABLE: "ir-d-na" };
const ORDER: Record<ReviewCheck["outcome"], number> = { FIX: 0, WARN: 1, EXCEPTED: 2, PENDING: 3, GO: 4, NOT_AVAILABLE: 5 };
const FDOT = { OK: "ir-d-go", WATCH: "ir-d-warn", FLAG: "ir-d-fix", NA: "ir-d-na" } as const;
const FORDER = { FLAG: 0, WATCH: 1, OK: 2, NA: 3 } as const;
const FLABEL = { OK: "Consistent", WATCH: "Worth a look", FLAG: "Does not match", NA: "Not available yet" } as const;
const OUTCOME_NOTE: Partial<Record<ReviewCheck["outcome"], string>> = { EXCEPTED: "Exception approved", PENDING: "Pending" };

/** The ring: one segment per check, coloured by outcome, with the number passed in the middle. */
function Ring({ checks }: { checks: ReviewCheck[] }) {
  const n = checks.length;
  const r = 54;
  const c = 2 * Math.PI * r;
  const seg = c / n - 4;
  const passed = checks.filter((x) => x.outcome === "GO").length;
  return (
    <svg className="ir-ring" viewBox="0 0 132 132" aria-label={`${passed} of ${n} checks passed`} role="img">
      <circle cx="66" cy="66" r={r} fill="none" className="ir-ring-track" strokeWidth="12" />
      {checks.map((x, i) => (
        <circle key={x.key} cx="66" cy="66" r={r} fill="none" className={DOT[x.outcome]} strokeWidth="12" strokeDasharray={`${seg} ${c - seg}`} strokeDashoffset={-i * (c / n) + c / 4} />
      ))}
      <text x="66" y="68" textAnchor="middle" className="ir-ring-num">
        {passed}/{n}
      </text>
      <text x="66" y="88" textAnchor="middle" className="ir-ring-sub">
        checks passed
      </text>
    </svg>
  );
}

export function IntelligenceReview({ v, appId }: { v: ReviewView; appId: string }) {
  const { review } = v;
  const meta = VERDICT[review.verdict];
  const fixes = review.items.filter((i) => i.kind === "FIX");
  const justify = review.items.filter((i) => i.kind === "JUSTIFY");
  const openJustify = justify.filter((i) => !v.answers[i.key]);
  const checks = [...review.checks].sort((a, b) => ORDER[a.outcome] - ORDER[b.outcome]);
  const reading = (k: string) => review.checks.find((c) => c.key === k)?.reading ?? "—";
  const headline =
    review.verdict === "GO"
      ? review.periculum === "PENDING"
        ? "Go so far"
        : "Ready to carry on"
      : review.verdict === "JUSTIFY"
        ? openJustify.length
          ? `Explain ${openJustify.length} point${openJustify.length === 1 ? "" : "s"} to continue`
          : "Justified"
        : review.returned
          ? "Returned to the RM to fix"
          : "Points to fix";
  const summary =
    review.verdict === "GO"
      ? review.periculum === "PENDING"
        ? "Every check so far passed. Statement analysis is still running; this review updates when it finishes."
        : "Every check passed."
      : review.verdict === "JUSTIFY"
        ? openJustify.length
          ? "Some readings are outside the usual range. The RM explains each one; the reviewer cannot move the request on until then."
          : "The RM has explained every flagged point. The answers travel with the request."
        : review.returned
          ? "The request breaks policy as submitted. The RM fixes the points below and resubmits, or asks the Unit Head for an exception."
          : "Statement analysis finished after the review had started. The reviewers decide how to proceed.";

  return (
    <section className="ir" aria-labelledby="ir-title">
      <div className="ir-top">
        <div className={`card ir-verdict ${meta.cls}`}>
          <div className="ir-vhead">
            <Ring checks={review.checks} />
            <div>
              <span className="ir-badge">● {meta.label}</span>
              <h2 id="ir-title">{headline}</h2>
              <p className="muted">{summary}</p>
            </div>
          </div>
          <div className="ir-meta">
            <div>
              Reviewed
              <b>{v.minutesAfterSubmission === null ? "—" : v.minutesAfterSubmission < 1 ? "At once" : `${Math.round(v.minutesAfterSubmission)} min`}</b>
              after submission
            </div>
            <div>
              Statement risk<b>{reading("STATEMENT_RISK")}</b>Periculum
            </div>
            <div>
              DSR<b>{reading("DSR")}</b>
              {review.checks.find((c) => c.key === "DSR")?.expected || "—"}
            </div>
            <div>
              Run<b>{v.runs}</b>
              {formatLagos(review.created_at)}
            </div>
          </div>
        </div>

        <div className="card ir-todo">
          {review.verdict === "GO" && (
            <>
              <h3>What happens next</h3>
              <p className="muted">Nothing is needed from the RM. This report travels with the request, so every approver sees the same review.</p>
            </>
          )}
          {review.verdict === "JUSTIFY" && (
            <>
              <h3>{v.canJustify ? "What you need to do" : openJustify.length ? "Waiting for the RM" : "The RM's justification"}</h3>
              {v.canJustify ? (
                <JustifyForm appId={appId} items={openJustify} />
              ) : (
                justify.map((i) => (
                  <div className="ir-item" key={i.key}>
                    <b>{i.title}</b>
                    <span>{i.detail}</span>
                    {v.answers[i.key] ? (
                      <blockquote className="ir-answer">
                        {v.answers[i.key].text}
                        <cite>
                          {v.answers[i.key].name}, {formatLagos(v.answers[i.key].given_at)}
                        </cite>
                      </blockquote>
                    ) : (
                      <span className="ir-wait">Not answered yet</span>
                    )}
                  </div>
                ))
              )}
            </>
          )}
          {review.verdict === "FIX" && (
            <>
              <h3>{review.returned ? "What needs fixing" : "Flagged after the review started"}</h3>
              {fixes.map((i) => (
                <div className="ir-item" key={i.key}>
                  <b>{i.title}</b>
                  <span>{i.detail}</span>
                </div>
              ))}
              {v.exception && (
                <div className="ir-ex">
                  <b>
                    Unit Head exception:{" "}
                    {v.exception.status === "REQUESTED" ? "waiting for a decision" : v.exception.status === "APPROVED" ? "approved" : v.exception.status === "DECLINED" ? "declined" : "withdrawn"}
                  </b>
                  <span>RM: {v.exception.reason}</span>
                  {v.exception.decision_note && (
                    <span>
                      {v.exception.decided_by_name}: {v.exception.decision_note}
                    </span>
                  )}
                  {v.exception.status === "APPROVED" && v.canRequestException === false && review.returned && <span>Resubmit the request to continue.</span>}
                </div>
              )}
              {v.canDecideException && v.exception && <DecideExceptionForm appId={appId} exceptionId={v.exception.id} />}
              {v.canRequestException && v.exception?.status !== "APPROVED" && (
                <div className="ir-actions">
                  <RequestExceptionForm appId={appId} />
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <div className="ir-sec">
        <h3>The checks</h3>
        <span className="muted small">Sources: SeedFi, Periculum statement analysis and blacklist search, ARAF product policy</span>
      </div>
      <div className="ir-checks">
        {checks.map((c) => (
          <div className="card ir-check" key={c.key}>
            <span className={`ir-dot ${DOT[c.outcome]}`} aria-hidden="true" />
            <div>
              <h4>{c.title}</h4>
              <p className="muted small">{c.detail}</p>
            </div>
            <div className={`ir-read ${c.outcome === "FIX" ? "ir-t-fix" : c.outcome === "WARN" || c.outcome === "EXCEPTED" ? "ir-t-warn" : ""}`}>
              {c.reading}
              <small>{OUTCOME_NOTE[c.outcome] ?? c.expected}</small>
            </div>
          </div>
        ))}
      </div>
      {review.findings?.length > 0 && (
        <>
          <div className="ir-sec">
            <h3>Documents against the credit calculator</h3>
            <span className="muted small">For the RM and reviewers to weigh; these do not change the verdict.</span>
          </div>
          <div className="card ir-findings">
            <div className="ir-frow ir-fhead" aria-hidden="true">
              <span />
              <span>Item</span>
              <span>Calculator</span>
              <span>Documents</span>
            </div>
            {[...review.findings]
              .sort((x, y) => FORDER[x.level] - FORDER[y.level])
              .map((f) => (
                <div className="ir-frow" key={f.key}>
                  <span className={`ir-dot ${FDOT[f.level]}`} aria-label={FLABEL[f.level]} />
                  <div>
                    <b>{f.title}</b>
                    <span className="muted small">{f.note}</span>
                  </div>
                  <span className="ir-fval" data-l="Calculator">{f.calculator ?? "—"}</span>
                  <span className={`ir-fval ${f.level === "FLAG" ? "ir-t-fix" : f.level === "WATCH" ? "ir-t-warn" : ""}`} data-l="Documents">
                    {f.documents ?? "—"}
                  </span>
                </div>
              ))}
          </div>
        </>
      )}

      <p className="small muted ir-foot">
        Review run {review.run_no} · {review.trigger === "PERICULUM" ? "updated when statement analysis finished" : review.trigger === "RESUBMITTED" ? "on resubmission" : "on submission"} · {formatLagos(review.created_at)}. ARAF Intelligence does not approve or decline credit; the reviewers decide.
      </p>
    </section>
  );
}
