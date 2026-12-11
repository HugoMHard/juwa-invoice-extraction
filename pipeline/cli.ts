/**
 * Pipeline B1 : PDF -> lecture OCR (Gemini) -> LLM structured output -> Zod -> contrôles -> JSON
 * Usage : npm run extract [-- fichier1.pdf fichier2.pdf ...]   (par défaut : invoices/*.pdf)
 */
import "dotenv/config";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { checkInvoice } from "./checks.ts";
import { extractInvoice, LLM_MODEL, OCR_MODEL, ocrPdf } from "./gemini.ts";
import { InvoiceResult, type AnyField } from "./schema.ts";

const OUT_DIR = "out";
const WEB_DATA = "web/public/data";
const WEB_PDFS = "web/public/pdfs";

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  orange: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

function show(f: AnyField): string {
  if (f.status === "illisible") return c.red("∅ NON LISIBLE");
  if (f.value === null) return c.orange(`? à vérifier (lecture proposée : ${f.candidate})`);
  const v = typeof f.value === "number" ? f.value.toLocaleString("fr-FR") : f.value;
  return f.status === "a_verifier" ? c.orange(`${v} ⚠`) : String(v);
}

async function processFile(path: string): Promise<InvoiceResult> {
  const name = basename(path, ".pdf");
  const cachePath = join(OUT_DIR, `${name}.ocr.json`);

  // L'OCR est mis en cache : relancer le script ne refait pas payer l'OCR.
  let ocr: { pages: string[]; model: string };
  if (existsSync(cachePath)) {
    ocr = JSON.parse(await readFile(cachePath, "utf8"));
    console.log(c.dim("  OCR : depuis le cache"));
  } else {
    ocr = await ocrPdf(path);
    await writeFile(cachePath, JSON.stringify(ocr, null, 2));
    console.log(c.dim(`  OCR : ${ocr.pages.length} page(s) lue(s)`));
  }
  const ocrText = ocr.pages.join("\n\n");

  const llm = await extractInvoice(ocrText);
  console.log(c.dim("  LLM : sortie structurée valide (Zod)"));

  const result = checkInvoice(llm, ocrText, {
    file: basename(path),
    pages: ocr.pages.length,
    ocr_model: ocr.model ?? OCR_MODEL,
    llm_model: LLM_MODEL,
    extracted_at: new Date().toISOString(),
  });
  return InvoiceResult.parse(result); // validation finale du JSON livré
}

function printResult(r: InvoiceResult) {
  console.log(`  Fournisseur : ${show(r.supplier_name)}`);
  console.log(`  N° facture  : ${show(r.invoice_number)}`);
  console.log(`  Date        : ${show(r.invoice_date)}`);
  r.lines.forEach((l, i) =>
    console.log(`  Ligne ${i + 1}     : ${show(l.description)} | qté ${show(l.quantity)} | P.U. ${show(l.unit_price)} | total ${show(l.line_total)}`),
  );
  console.log(`  Total HT    : ${show(r.totals.total_ht)}`);
  console.log(`  TVA         : ${show(r.totals.vat_rate)} % = ${show(r.totals.vat_amount)}`);
  console.log(`  Total TTC   : ${show(r.totals.total_ttc)}`);
  if (r.warnings.length === 0) console.log(c.green("  ✔ Aucun avertissement"));
  for (const w of r.warnings) console.log((w.level === "illisible" ? c.red : c.orange)(`  ⚠ ${w.message}`));
  for (const rem of r.document_remarks) console.log(c.dim(`  · ${rem}`));
}

async function main() {
  const args = process.argv.slice(2);
  const files = args.length > 0 ? args : (await readdir("invoices")).filter((f) => f.endsWith(".pdf")).sort().map((f) => join("invoices", f));
  if (files.length === 0) throw new Error("Aucun PDF à traiter.");

  for (const dir of [OUT_DIR, WEB_DATA, WEB_PDFS]) await mkdir(dir, { recursive: true });
  const indexPath = join(WEB_DATA, "index.json");
  const index = new Set<string>(existsSync(indexPath) ? JSON.parse(await readFile(indexPath, "utf8")) : []);

  for (const file of files) {
    console.log(c.bold(`\n▶ ${basename(file)}`));
    try {
      const result = await processFile(file);
      printResult(result);
      const json = JSON.stringify(result, null, 2);
      const name = basename(file, ".pdf");
      await writeFile(join(OUT_DIR, `${name}.json`), json);
      await writeFile(join(WEB_DATA, `${name}.json`), json);
      await copyFile(file, join(WEB_PDFS, basename(file)));
      index.add(`${name}.json`);
    } catch (err) {
      console.error(c.red(`  ✖ échec : ${(err as Error).message}`));
    }
  }
  await writeFile(indexPath, JSON.stringify([...index].sort(), null, 2));
  console.log(c.dim(`\nJSON écrits dans ${OUT_DIR}/ et ${WEB_DATA}/ (interface : npm run dev)`));
}

main().catch((err) => {
  console.error(c.red(err.message));
  process.exit(1);
});
