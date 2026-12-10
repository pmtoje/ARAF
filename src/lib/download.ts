/**
 * Content-Disposition for a download. Header values must be Latin-1, so the plain `filename` is an ASCII
 * fallback and the real name is carried in the RFC 5987 `filename*` parameter. This keeps downloads working
 * for statements and attachments whose names contain non-English characters.
 */
export function contentDisposition(filename: string, mode: "attachment" | "inline" = "attachment"): string {
  const clean = filename.replace(/[\r\n\t]/g, " ").trim() || "file";
  const ascii = clean.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
