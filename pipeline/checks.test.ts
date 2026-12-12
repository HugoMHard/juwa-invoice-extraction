// Tests hors ligne (aucun appel API) : `npm test`. Ils prouvent les règles de sûreté du pipeline.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInvoice } from "./checks.ts";
import type { LlmInvoice } from "./schema.ts";

const OCR = `ATELIER TEST SAS
Facture n° F-001 du 12/06/2026
Vérin | 4 | 95,00 € | 285,00 €
Joint | 1 | 100,00 € | 100,00 €
Total HT 385,00 €
TVA 20 % 77,00 €
Total TTC 462,00 €`;

const f = <T>(value: T | null, evidence: string | null = null, doubt: string | null = null) => ({ value, evidence, doubt });
const source = { file: "t.pdf", pages: 1, ocr_model: "test", llm_model: "test", extracted_at: "2026-01-01T00:00:00Z" };

/** Sortie de LLM cohérente avec OCR, hors erreur volontaire de la ligne 1 (4 x 95 = 380, imprimé 285). */
const base = (): LlmInvoice => ({
  supplier_name: f("ATELIER TEST SAS", "ATELIER TEST SAS"),
  invoice_number: f("F-001", "F-001"),
  invoice_date: f("2026-06-12", "12/06/2026"),
  currency: "EUR",
  lines: [
    { description: f("Vérin", "Vérin"), quantity: f(4, "4"), unit_price: f(95, "95,00 €"), line_total: f(285, "285,00 €") },
    { description: f("Joint", "Joint"), quantity: f(1, "1"), unit_price: f(100, "100,00 €"), line_total: f(100, "100,00 €") },
  ],
  total_ht: f(385, "385,00 €"),
  vat_rate: f(20, "20 %"),
  vat_amount: f(77, "77,00 €"),
  total_ttc: f(462, "462,00 €"),
  document_remarks: [],
});

test("valeur inventée (absente du texte) : null, illisible, avertissement", () => {
  const llm = base();
  llm.total_ttc = f(9999, "9 999,00 €");
  const r = checkInvoice(llm, OCR, source);
  assert.equal(r.totals.total_ttc.value, null);
  assert.equal(r.totals.total_ttc.status, "illisible");
  assert.ok(r.warnings.some((w) => w.path === "totals.total_ttc" && w.level === "illisible"));
  assert.equal(r.status, "a_verifier");
});

test("doute exprimé par le modèle : null, lecture proposée gardée en candidate", () => {
  const llm = base();
  llm.invoice_number = f("F-001", "F-001", "chiffre recouvert par un tampon");
  const r = checkInvoice(llm, OCR, source);
  assert.equal(r.invoice_number.value, null);
  assert.equal(r.invoice_number.candidate, "F-001");
  assert.equal(r.invoice_number.status, "a_verifier");
});

test("erreur de calcul du document : valeur gardée, marquée à vérifier", () => {
  const r = checkInvoice(base(), OCR, source);
  assert.equal(r.lines[0]!.line_total.value, 285);
  assert.equal(r.lines[0]!.line_total.status, "a_verifier");
  assert.ok(r.warnings.some((w) => w.path === "lines[0].line_total"));
});

test("facture cohérente : fiable, aucun avertissement", () => {
  // Même facture, mais avec une ligne 1 juste (4 x 95 = 380) : HT 480, TVA 96, TTC 576.
  const ocr = OCR.replace("285,00 €", "380,00 €").replace("385,00 €", "480,00 €").replace("77,00 €", "96,00 €").replace("462,00 €", "576,00 €");
  const llm = base();
  llm.lines[0]!.line_total = f(380, "380,00 €");
  llm.total_ht = f(480, "480,00 €");
  llm.vat_amount = f(96, "96,00 €");
  llm.total_ttc = f(576, "576,00 €");
  const r = checkInvoice(llm, ocr, source);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.status, "fiable");
});
