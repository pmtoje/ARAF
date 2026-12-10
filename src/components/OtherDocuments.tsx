"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Plus, Upload, X } from "lucide-react";
import { chunkedUpload, formatBytes } from "@/lib/chunked-upload";

type RowState = { kind: "idle" } | { kind: "uploading"; pct: number } | { kind: "done"; msg: string } | { kind: "error"; msg: string };
type Row = { key: number; name: string; file: File | null; state: RowState };

const blank = (key: number): Row => ({ key, name: "", file: null, state: { kind: "idle" } });

/**
 * "Other documents": any document the RM wants to add that has no slot of its own. Each row is a
 * name and a file; "+ Add another" adds a row. Rows upload as SUPPORTING with the RM's name for it.
 */
export function OtherDocuments({ applicationId }: { applicationId: string }) {
  const router = useRouter();
  const next = useRef(1);
  const [rows, setRows] = useState<Row[]>([blank(0)]);
  const set = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const upload = (row: Row) => {
    const name = row.name.replace(/\s+/g, " ").trim();
    if (!name) return set(row.key, { state: { kind: "error", msg: "Name the document first, e.g. “Tenancy agreement”." } });
    if (name.length > 80) return set(row.key, { state: { kind: "error", msg: "Keep the name to 80 characters." } });
    if (!row.file) return set(row.key, { state: { kind: "error", msg: "Choose a file to upload." } });
    const file = row.file;
    set(row.key, { state: { kind: "uploading", pct: 0 } });
    void chunkedUpload({
      file,
      target: "APPLICATION",
      targetId: applicationId,
      category: "SUPPORTING",
      fields: { description: name },
      onProgress: (pct) => set(row.key, { state: { kind: "uploading", pct } }),
    }).then((r) => {
      if (!r.ok && r.expired) {
        window.location.replace(`/session-expired?reason=IDLE_TIMEOUT&next=${encodeURIComponent(location.pathname + location.search)}`);
        return;
      }
      if (r.ok) {
        set(row.key, { state: { kind: "done", msg: r.result.scanStatus === "CLEAN" ? `${name} uploaded.` : `${name} uploaded; in quarantine until the scan completes.` } });
        router.refresh();
      } else if (!r.cancelled) set(row.key, { state: { kind: "error", msg: r.error } });
      else set(row.key, { state: { kind: "idle" } });
    });
  };

  const add = () => setRows((rs) => [...rs, blank(next.current++)]);
  const remove = (key: number) => setRows((rs) => (rs.length > 1 ? rs.filter((r) => r.key !== key) : [blank(next.current++)]));

  return (
    <div className="other-docs" role="group" aria-labelledby="od-t">
      <div className="other-docs-head">
        <strong id="od-t" className="small">
          Other documents
        </strong>
        <span className="small muted">Anything else that supports the request. Name each one so reviewers know what it is.</span>
      </div>
      {rows.map((row, i) => {
        const busy = row.state.kind === "uploading";
        const done = row.state.kind === "done";
        return (
          <div className="other-docs-row" key={row.key}>
            <div className="field">
              <label htmlFor={`od-n-${row.key}`}>Document name</label>
              <input id={`od-n-${row.key}`} type="text" maxLength={80} placeholder="e.g. Tenancy agreement" value={row.name} disabled={busy || done} onChange={(e) => set(row.key, { name: e.target.value, state: { kind: "idle" } })} />
            </div>
            <div className="field">
              <label htmlFor={`od-f-${row.key}`}>File</label>
              <input id={`od-f-${row.key}`} type="file" accept=".pdf,.png,.jpg,.jpeg,.docx,.xlsx" disabled={busy || done} onChange={(e) => set(row.key, { file: e.target.files?.[0] ?? null, state: { kind: "idle" } })} />
            </div>
            <div className="other-docs-act">
              {!done && (
                <button type="button" className="btn btn-dark btn-sm" onClick={() => upload(row)} disabled={busy}>
                  <Upload className="icon" aria-hidden="true" /> {busy ? `${row.state.kind === "uploading" ? row.state.pct : 0}%` : "Upload"}
                </button>
              )}
              {!busy && (rows.length > 1 || row.name || row.file) && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => remove(row.key)} aria-label={`Remove row ${i + 1}`}>
                  <X className="icon" aria-hidden="true" />
                </button>
              )}
            </div>
            {row.state.kind === "done" && (
              <div className="alert alert-success other-docs-msg" role="status">
                <CheckCircle2 className="icon" aria-hidden="true" />
                {row.state.msg}
              </div>
            )}
            {row.state.kind === "error" && (
              <div className="alert alert-error other-docs-msg" role="alert">
                <AlertTriangle className="icon" aria-hidden="true" />
                {row.state.msg}
              </div>
            )}
            {row.file && row.state.kind === "idle" && <span className="small muted other-docs-msg">{row.file.name} · {formatBytes(row.file.size)}</span>}
          </div>
        );
      })}
      <button type="button" className="btn btn-ghost btn-sm other-docs-add" onClick={add}>
        <Plus className="icon" aria-hidden="true" /> Add another
      </button>
    </div>
  );
}
