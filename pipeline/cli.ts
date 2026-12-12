/**
 * Pipeline B1 : PDF -> OCR -> LLM -> LLM structured output -> Zod -> contrôles -> JSON
 * Usage : npm run extract [-- fichier1.pdf fichier2.pdf ...]   (par défaut : invoices/*.pdf)
 */
import "dotenv/config";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { checkInvoice } from "./checks.ts";
import { decide } from "./errors.ts";
import { extractInvoice } from "./llm.ts";
import { API_TIMEOUT_S, pickProvider, type Provider } from "./providers.ts";
import { InvoiceResult, type AnyField } from "./schema.ts";

const OUT_DIR = "out";
const CACHE_DIR = "cache"; // versionné : dernier résultat valide de chaque PDF (clé = empreinte du fichier)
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

/** Identifiant du fichier = empreinte de son contenu : même PDF, même ID, quel que soit son nom. */
const fileId = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex").slice(0, 12);

/** Appel API réel : lecture OCR puis sortie structurée. */
async function extractLive(provider: Provider, path: string): Promise<InvoiceResult> {
  const pages = await provider.ocr(path);
  console.log(c.dim(`  OCR : ${pages.length} page(s) lue(s)`));
  const ocrText = pages.join("\n\n");
  const llm = await extractInvoice(provider, ocrText);
  console.log(c.dim("  LLM : sortie structurée valide (Zod)"));
  return InvoiceResult.parse(
    checkInvoice(llm, ocrText, {
      file: basename(path),
      pages: pages.length,
      ocr_model: `${provider.name} ${provider.ocrModel}`,
      llm_model: provider.llmModel,
      extracted_at: new Date().toISOString(),
    }),
  );
}

const wait = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
/**
 * On passe toujours par l'API (pour une démo en direct). Si elle échoue ou ne répond pas à temps :
 *  - un résultat en cache existe pour ce fichier -> on le sert tout de suite, signalé comme tel ;
 *  - sinon on réessaie après 20, 40 puis 60 s (quota de requêtes du palier gratuit).
 */
async function processFile(provider: Provider, path: string): Promise<InvoiceResult> {
  const cachePath = join(CACHE_DIR, `${await fileId(path)}.json`);
  let cached: InvoiceResult | null = null;
  if (existsSync(cachePath)) {
    try {
      cached = InvoiceResult.parse(JSON.parse(await readFile(cachePath, "utf8")));
    } catch {
      console.log(c.dim("  cache illisible (ancien schéma ?) : ignoré"));
    }
  }
  const delays = cached ? [] : [20, 40, 60];

  for (let attempt = 0; ; attempt++) {
    try {
      const result = await extractLive(provider, path);
      await mkdir(dirname(cachePath), { recursive: true });
      await writeFile(cachePath, JSON.stringify(result, null, 2));
      return result;
    } catch (err) {
      const status = (err as { status?: number }).status;
      const reason =
        (err as Error).name === "TimeoutError" || (err as Error).name === "AbortError" ? `pas de réponse en ${API_TIMEOUT_S} s`
        : status === 429 ? "quota de requêtes atteint"
        : status && status >= 500 ? `service indisponible (HTTP ${status})`
        : (err as Error).message.slice(0, 160);
      const action = decide(err, cached !== null);
      if (cached && action === "fallback") {
        console.log(c.orange(`  ↩ API indisponible (${reason}) : résultat du cache (${cached.source.extracted_at.slice(0, 16).replace("T", " ")})`));
        return { ...cached, source: { ...cached.source, fallback_reason: reason } };
      }
      if (action === "fail" || attempt >= delays.length) throw err;
      console.log(c.orange(`  ↻ API indisponible (${reason}) : nouvel essai dans ${delays[attempt]} s`));
      await wait(delays[attempt]!);
    }
  }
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

  const provider = pickProvider();
  console.log(c.dim(`Fournisseur : ${provider.name} (OCR ${provider.ocrModel}, LLM ${provider.llmModel})`));

  let failed = 0;
  for (const file of files) {
    console.log(c.bold(`\n▶ ${basename(file)}`));
    try {
      const result = await processFile(provider, file);
      printResult(result);
      const json = JSON.stringify(result, null, 2);
      const name = basename(file, ".pdf");
      await writeFile(join(OUT_DIR, `${name}.json`), json);
      await writeFile(join(WEB_DATA, `${name}.json`), json);
      await copyFile(file, join(WEB_PDFS, basename(file)));
      index.add(`${name}.json`);
    } catch (err) {
      failed++;
      console.error(c.red(`  ✖ échec : ${(err as Error).message}`));
    }
  }
  if (failed > 0) process.exitCode = 1; // un script ou une CI doit voir l'échec
  await writeFile(indexPath, JSON.stringify([...index].sort(), null, 2));
  console.log(c.dim(`\nJSON écrits dans ${OUT_DIR}/ et ${WEB_DATA}/ (interface : npm run dev)`));
}

main().catch((err) => {
  console.error(c.red(err.message));
  process.exit(1);
});
