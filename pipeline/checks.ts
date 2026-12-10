/**
 * Étape 3 : contrôles déterministes, en code (pas par un second LLM).
 *  a) Ancrage : chaque valeur doit se retrouver dans le texte lu par l'OCR,
 *     sinon elle est peut-être inventée -> null + avertissement.
 *  b) Doutes exprimés par le modèle -> null + lecture proposée en "candidate".
 *  c) Cohérence arithmétique : qté × P.U., somme des lignes, TVA, TTC.
 *     Une incohérence ne vide pas la valeur (elle a bien été lue) mais la
 *     marque "à vérifier" : c'est peut-être le document qui est faux.
 */
import type { AnyField, InvoiceResult, LlmInvoice, NumberField, TextField, Warning } from "./schema.ts";

type LlmField<T> = { value: T | null; evidence: string | null; doubt: string | null };

const TOL = 0.02; // tolérance d'arrondi, en euros

export function normalize(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[|*#_`>\\]/g, " ")
    .replace(/[^\p{L}\p{N},.%/-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Tous les nombres présents dans un texte, lus au format français ou anglais. */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  const parse = (raw: string) => {
    let s = raw.replace(/[\s  ]/g, "");
    if (s.includes(",") && s.includes(".")) s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
    else s = s.replace(",", ".");
    const n = Number(s);
    if (Number.isFinite(n)) out.push(n);
  };
  // lecture « groupée » (1 944,00) puis lecture mot à mot (4 | 486,00)
  for (const m of text.matchAll(/\d{1,3}(?:[   .]\d{3})+(?:,\d+)?/g)) parse(m[0]);
  for (const m of text.matchAll(/\d+(?:[.,]\d+)?/g)) parse(m[0]);
  return out;
}

function tokenCoverage(needle: string, haystack: string): number {
  const tokens = normalize(needle).split(" ").filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  const hay = normalize(haystack);
  return tokens.filter((t) => hay.includes(t)).length / tokens.length;
}

function isRealIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

type Kind = "text" | "number" | "date";

function buildField<T extends string | number>(
  path: string,
  label: string,
  f: LlmField<T>,
  kind: Kind,
  ocr: string,
  ocrNumbers: number[],
  warnings: Warning[],
) {
  const out = { value: f.value, status: "fiable", candidate: null, evidence: f.evidence, warnings: [] } as {
    value: T | null;
    status: "fiable" | "a_verifier" | "illisible";
    candidate: T | null;
    evidence: string | null;
    warnings: string[];
  };
  const flag = (level: "a_verifier" | "illisible", message: string) => {
    out.status = level === "illisible" || out.status === "illisible" ? "illisible" : "a_verifier";
    out.warnings.push(message);
    warnings.push({ path, level, message: `${label} : ${message}` });
  };

  if (f.value === null) {
    flag("illisible", f.doubt ? `non lisible de façon fiable (${f.doubt})` : "absent ou non lisible sur le document");
    return out;
  }

  // a) ancrage dans le texte OCR
  let grounded: boolean;
  if (kind === "number") grounded = ocrNumbers.some((n) => Math.abs(n - (f.value as number)) < 0.005);
  else if (kind === "date") grounded = isRealIsoDate(f.value as string) && !!f.evidence && tokenCoverage(f.evidence, ocr) >= 0.8;
  else grounded = tokenCoverage(f.value as string, ocr) >= 0.8;

  if (!grounded) {
    out.value = null;
    out.evidence = null;
    flag("illisible", "valeur introuvable dans le texte lu : écartée pour ne pas risquer une invention");
    return out;
  }

  // b) doute exprimé par le modèle : on ne publie pas la valeur, on la propose
  if (f.doubt) {
    out.candidate = f.value;
    out.value = null;
    flag("a_verifier", `lecture incertaine (${f.doubt})`);
  }
  return out;
}

const fmt = (n: number) => n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function checkInvoice(
  llm: LlmInvoice,
  ocrText: string,
  source: InvoiceResult["source"],
): InvoiceResult {
  const warnings: Warning[] = [];
  const nums = numbersIn(ocrText);
  const B = <T extends string | number>(path: string, label: string, f: LlmField<T>, kind: Kind) =>
    buildField(path, label, f, kind, ocrText, nums, warnings);

  const supplier_name = B("supplier_name", "Fournisseur", llm.supplier_name, "text") as TextField;
  const invoice_number = B("invoice_number", "Numéro de facture", llm.invoice_number, "text") as TextField;
  const invoice_date = B("invoice_date", "Date", llm.invoice_date, "date") as TextField;

  const lines = llm.lines.map((l, i) => ({
    description: B(`lines[${i}].description`, `Ligne ${i + 1}, désignation`, l.description, "text") as TextField,
    quantity: B(`lines[${i}].quantity`, `Ligne ${i + 1}, quantité`, l.quantity, "number") as NumberField,
    unit_price: B(`lines[${i}].unit_price`, `Ligne ${i + 1}, prix unitaire`, l.unit_price, "number") as NumberField,
    line_total: B(`lines[${i}].line_total`, `Ligne ${i + 1}, total`, l.line_total, "number") as NumberField,
  }));
  const totals = {
    total_ht: B("totals.total_ht", "Total HT", llm.total_ht, "number") as NumberField,
    vat_rate: B("totals.vat_rate", "Taux de TVA", llm.vat_rate, "number") as NumberField,
    vat_amount: B("totals.vat_amount", "Montant de TVA", llm.vat_amount, "number") as NumberField,
    total_ttc: B("totals.total_ttc", "Total TTC", llm.total_ttc, "number") as NumberField,
  };

  // c) cohérence arithmétique
  const inconsistent = (path: string, f: AnyField, message: string) => {
    if (f.status === "fiable") f.status = "a_verifier";
    f.warnings.push(message);
    warnings.push({ path, level: "a_verifier", message });
  };

  lines.forEach((l, i) => {
    const q = l.quantity.value, pu = l.unit_price.value, lt = l.line_total.value;
    if (q !== null && pu !== null && lt !== null && Math.abs(q * pu - lt) > TOL) {
      inconsistent(`lines[${i}].line_total`, l.line_total,
        `Ligne ${i + 1} : ${fmt(q)} × ${fmt(pu)} = ${fmt(q * pu)}, mais le document indique ${fmt(lt)}`);
    }
  });

  const ht = totals.total_ht.value;
  const lineTotals = lines.map((l) => l.line_total.value);
  if (ht !== null && lineTotals.length > 0 && lineTotals.every((v) => v !== null)) {
    const sum = (lineTotals as number[]).reduce((a, b) => a + b, 0);
    if (Math.abs(sum - ht) > TOL) {
      inconsistent("totals.total_ht", totals.total_ht,
        `La somme des lignes fait ${fmt(sum)}, mais le total HT indiqué est ${fmt(ht)}`);
    }
  }

  const rate = totals.vat_rate.value, vat = totals.vat_amount.value, ttc = totals.total_ttc.value;
  if (ht !== null && rate !== null && vat !== null && Math.abs((ht * rate) / 100 - vat) > TOL) {
    inconsistent("totals.vat_amount", totals.vat_amount,
      `${fmt(ht)} × ${rate} % = ${fmt((ht * rate) / 100)}, mais la TVA indiquée est ${fmt(vat)}`);
  }
  if (ht !== null && vat !== null && ttc !== null && Math.abs(ht + vat - ttc) > TOL) {
    inconsistent("totals.total_ttc", totals.total_ttc,
      `${fmt(ht)} + ${fmt(vat)} = ${fmt(ht + vat)}, mais le total TTC indiqué est ${fmt(ttc)}`);
  }
  if (llm.lines.length === 0) {
    warnings.push({ path: "lines", level: "illisible", message: "Aucune ligne de produit n'a pu être lue" });
  }

  return {
    source,
    status: warnings.length === 0 ? "fiable" : "a_verifier",
    supplier_name,
    invoice_number,
    invoice_date,
    currency: llm.currency,
    lines,
    totals,
    warnings,
    document_remarks: llm.document_remarks,
    ocr_text: ocrText,
  };
}
