import { useEffect, useState } from "react";
import type { AnyField, InvoiceResult } from "../../pipeline/schema.ts";

/** Champ sélectionné : son chemin (ex. "lines[1].line_total"), son libellé et son contenu. */
type Selection = { path: string; label: string; field: AnyField } | null;

let displayCurrency = "EUR"; // devise de la facture affichée (renseignée au rendu de App)
const money = (n: number, cur: string | null = displayCurrency) => {
  const code = cur?.toUpperCase() || "EUR";
  try {
    return n.toLocaleString("fr-FR", { style: "currency", currency: code });
  } catch {
    return `${num(n)} ${code}`; // code de devise inconnu
  }
};
const num = (n: number) => n.toLocaleString("fr-FR");
const date = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

const STATUS_TEXT = {
  fiable: "Fiable",
  a_verifier: "À vérifier",
  illisible: "Non lisible",
} as const;

export default function App() {
  const [invoices, setInvoices] = useState<InvoiceResult[]>([]);
  const [current, setCurrent] = useState(0);
  const [selection, setSelection] = useState<Selection>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/data/index.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("index.json introuvable"))))
      .then((names: string[]) => Promise.all(names.map((n) => fetch(`/data/${n}`).then((r) => r.json()))))
      .then(setInvoices)
      .catch(() => setError("Aucune extraction trouvée. Lancez d'abord : npm run extract"));
  }, []);

  if (error) return <p className="empty">{error}</p>;
  if (invoices.length === 0) return <p className="empty">Chargement…</p>;

  const inv = invoices[current]!;
  displayCurrency = inv.currency?.toUpperCase() || "EUR";
  const select = (path: string, label: string, field: AnyField) => setSelection({ path, label, field });

  return (
    <div className="layout">
      <aside className="list">
        <h1>Factures fournisseurs</h1>
        <p className="hint">Lecture automatique. Ce qui est en couleur demande votre attention.</p>
        {invoices.map((it, i) => (
          <button
            key={it.source.file}
            className={`card ${i === current ? "active" : ""}`}
            onClick={() => {
              setCurrent(i);
              setSelection(null);
            }}
          >
            <span className="card-title">{it.supplier_name.value ?? it.supplier_name.candidate ?? "Fournisseur non lisible"}</span>
            <span className="card-sub">
              {it.totals.total_ttc.value !== null ? money(it.totals.total_ttc.value, it.currency) : "Montant à vérifier"}
            </span>
            <StatusPill count={it.warnings.length} />
          </button>
        ))}
        <Legend />
      </aside>

      <main className="sheet">
        {inv.source.fallback_reason && (
          <div className="banner warn">
            ↩ Résultat du cache : l'API n'a pas répondu ({inv.source.fallback_reason}). Ces valeurs viennent de la lecture du{" "}
            {new Date(inv.source.extracted_at).toLocaleString("fr-FR")}.
          </div>
        )}
        <Banner inv={inv} onPick={(path) => pickByPath(inv, path, select)} />

        <header className="sheet-head">
          <div>
            <div className="label">Fournisseur</div>
            <Value big path="supplier_name" label="Fournisseur" field={inv.supplier_name} onSelect={select} selected={selection?.path} />
          </div>
          <div className="right">
            <div className="label">Facture n°</div>
            <Value path="invoice_number" label="Numéro de facture" field={inv.invoice_number} onSelect={select} selected={selection?.path} />
            <div className="label">Date</div>
            <Value path="invoice_date" label="Date" field={inv.invoice_date} format={(v) => date(String(v))} onSelect={select} selected={selection?.path} />
          </div>
        </header>

        <table className="lines">
          <thead>
            <tr>
              <th className="l">Désignation</th>
              <th>Qté</th>
              <th>Prix unitaire HT</th>
              <th>Total HT</th>
            </tr>
          </thead>
          <tbody>
            {inv.lines.map((l, i) => (
              <tr key={i}>
                <td className="l">
                  <Value path={`lines[${i}].description`} label={`Ligne ${i + 1}, désignation`} field={l.description} onSelect={select} selected={selection?.path} />
                </td>
                <td>
                  <Value path={`lines[${i}].quantity`} label={`Ligne ${i + 1}, quantité`} field={l.quantity} format={(v) => num(Number(v))} onSelect={select} selected={selection?.path} />
                </td>
                <td>
                  <Value path={`lines[${i}].unit_price`} label={`Ligne ${i + 1}, prix unitaire`} field={l.unit_price} format={(v) => money(Number(v))} onSelect={select} selected={selection?.path} />
                </td>
                <td>
                  <Value path={`lines[${i}].line_total`} label={`Ligne ${i + 1}, total`} field={l.line_total} format={(v) => money(Number(v))} onSelect={select} selected={selection?.path} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="totals">
          <Row label="Total HT" path="totals.total_ht" field={inv.totals.total_ht} onSelect={select} selected={selection?.path} />
          <Row label={`TVA ${inv.totals.vat_rate.value !== null ? `${num(inv.totals.vat_rate.value)} %` : ""}`} path="totals.vat_amount" field={inv.totals.vat_amount} onSelect={select} selected={selection?.path} />
          <Row strong label="Total TTC" path="totals.total_ttc" field={inv.totals.total_ttc} onSelect={select} selected={selection?.path} />
        </div>
      </main>

      <SourcePanel inv={inv} selection={selection} />
    </div>
  );
}

function pickByPath(inv: InvoiceResult, path: string, select: (p: string, l: string, f: AnyField) => void) {
  const m = path.match(/^lines\[(\d+)\]\.(\w+)$/);
  if (m) {
    const line = inv.lines[Number(m[1])];
    const key = m[2] as keyof NonNullable<typeof line>;
    if (line) select(path, `Ligne ${Number(m[1]) + 1}`, line[key]);
    return;
  }
  if (path.startsWith("totals.")) {
    const key = path.slice(7) as keyof InvoiceResult["totals"];
    select(path, key, inv.totals[key]);
    return;
  }
  const top = { supplier_name: inv.supplier_name, invoice_number: inv.invoice_number, invoice_date: inv.invoice_date }[path];
  if (top) select(path, path, top);
}

function StatusPill({ count }: { count: number }) {
  return count === 0 ? (
    <span className="pill ok">✓ Tout est lisible et cohérent</span>
  ) : (
    <span className="pill warn">⚠ {count} point{count > 1 ? "s" : ""} à vérifier</span>
  );
}

function Banner({ inv, onPick }: { inv: InvoiceResult; onPick: (path: string) => void }) {
  if (inv.warnings.length === 0)
    return <div className="banner ok">✓ Facture prête : toutes les valeurs ont été retrouvées dans le document et les calculs sont justes.</div>;
  return (
    <div className="banner warn">
      <strong>
        ⚠ {inv.warnings.length} point{inv.warnings.length > 1 ? "s" : ""} à vérifier sur l'original avant d'utiliser cette facture
      </strong>
      <ul>
        {inv.warnings.map((w, i) => (
          <li key={i}>
            <button className="link" onClick={() => onPick(w.path)}>
              {w.message}
            </button>
          </li>
        ))}
      </ul>
      {inv.document_remarks.length > 0 && <p className="remarks">Sur le document : {inv.document_remarks.join(" · ")}</p>}
    </div>
  );
}

type ValueProps = {
  path: string;
  label: string;
  field: AnyField;
  onSelect: (p: string, l: string, f: AnyField) => void;
  selected?: string;
  format?: (v: string | number) => string;
  big?: boolean;
};

function Value({ path, label, field, onSelect, selected, format = String, big }: ValueProps) {
  const cls = `value ${field.status} ${selected === path ? "selected" : ""} ${big ? "big" : ""}`;
  let content: string;
  if (field.status === "illisible") content = "Non lisible : voir l'original";
  else if (field.value === null) content = `À vérifier${field.candidate !== null ? ` (lu : ${format(field.candidate)} ?)` : ""}`;
  else content = format(field.value);
  return (
    <button className={cls} onClick={() => onSelect(path, label, field)} title="Voir d'où vient cette donnée">
      {field.status !== "fiable" && <span aria-hidden>{field.status === "illisible" ? "✕ " : "⚠ "}</span>}
      {content}
    </button>
  );
}

function Row(props: Omit<ValueProps, "format"> & { strong?: boolean }) {
  return (
    <div className={`total-row ${props.strong ? "strong" : ""}`}>
      <span>{props.label}</span>
      <Value {...props} format={(v) => money(Number(v))} />
    </div>
  );
}

function SourcePanel({ inv, selection }: { inv: InvoiceResult; selection: Selection }) {
  const pdf = `/pdfs/${inv.source.file}`;
  return (
    <aside className="source">
      <h2>D'où vient cette donnée ?</h2>
      {selection ? (
        <div className="evidence">
          <div className="label">{selection.label}</div>
          <span className={`pill ${selection.field.status === "fiable" ? "ok" : selection.field.status === "illisible" ? "bad" : "warn"}`}>
            {STATUS_TEXT[selection.field.status]}
          </span>
          {selection.field.evidence ? (
            <blockquote>« {selection.field.evidence} »</blockquote>
          ) : (
            <p className="muted">Aucun passage du document ne permet de confirmer cette valeur.</p>
          )}
          {selection.field.warnings.map((w, i) => (
            <p key={i} className="field-warning">⚠ {w}</p>
          ))}
        </div>
      ) : (
        <p className="muted">Cliquez sur une valeur de la facture pour voir le passage du document d'où elle a été lue.</p>
      )}
      <div className="doc">
        <div className="label">Document d'origine</div>
        <a href={pdf} target="_blank" rel="noreferrer">
          {inv.source.file} ({inv.source.pages} page{inv.source.pages > 1 ? "s" : ""}) ↗
        </a>
        <iframe title="Facture d'origine" src={pdf} />
        <p className="tiny">
          Lu le {new Date(inv.source.extracted_at).toLocaleString("fr-FR")} · {inv.source.ocr_model} + {inv.source.llm_model}
        </p>
      </div>
    </aside>
  );
}

function Legend() {
  return (
    <div className="legend">
      <div><span className="dot ok" /> Fiable : lu et vérifié</div>
      <div><span className="dot warn" /> À vérifier : douteux ou incohérent</div>
      <div><span className="dot bad" /> Non lisible : jamais deviné</div>
    </div>
  );
}
