import { z } from "zod";
import { LlmInvoice } from "./schema.ts";
import type { Msg, Provider } from "./providers.ts";

const SYSTEM_PROMPT = `Tu extrais les données d'une facture fournisseur à partir du texte OCR fourni.

PRINCIPES
1. N'utilise QUE le texte fourni. N'invente rien. Ne calcule jamais une valeur absente (ne déduis pas un total à partir des lignes).
2. Champ absent, masqué ou illisible : value = null, evidence = null, et explique pourquoi dans doubt.
3. evidence : recopie mot pour mot un extrait court du texte OCR contenant la valeur.
4. Recopie les montants tels qu'imprimés, même s'ils te semblent faux : ne corrige pas les erreurs de calcul du document.
5. Nombres : notation décimale avec un point (1944.5). Dates : AAAA-MM-JJ ; une date JJ/MM/AA se lit jour/mois/année.
6. TVA non applicable (franchise en base, autoliquidation, export hors UE, mention "art. 293 B") : vat_rate = 0 et vat_amount = 0, avec la mention comme evidence. Avoir ou note de crédit : montants négatifs, avec leur signe.
7. lines = uniquement les produits ou services facturés (frais de port inclus s'ils forment une ligne), jamais les lignes de total.

QUAND RENSEIGNER "doubt"
Un doute ne se déclare que si deux lectures plausibles donneraient une valeur DIFFÉRENTE (un chiffre abîmé, un texte recouvert par une annotation, un montant ambigu). Dans ce cas donne ta meilleure lecture et décris le doute.
Ne déclare PAS de doute pour :
- la casse (MAJUSCULES, minuscules), les accents, la ponctuation, les espaces ou les césures : "ATELIER MÉCA-PRÉCISION" et "Atelier Méca-Précision" sont le même nom ;
- un nom écrit sous deux formes dont l'une est plus complète (forme juridique SAS, SARL, SASU, EURL, SA, "& Cie"...) : c'est la même entité ;
- une erreur de calcul imprimée sur la facture (quantité x prix unitaire différent du total, total HT qui ne correspond pas aux lignes) : elle est détectée par du code, pas par toi. Recopie les chiffres tels quels et, si tu le juges utile, mentionne-la dans document_remarks.
Réserve doubt à la LECTURE du document. Une incohérence du document n'est pas un doute de lecture.

NOM DU FOURNISSEUR (supplier_name)
- C'est l'émetteur de la facture, jamais le client ("Facturé à", "Client", "Livré à").
- Si le même nom apparaît en en-tête et dans une mention légale (pied de page, ligne de capital, RCS), prends la forme la plus complète, forme juridique comprise, avec la casse de la mention légale si l'en-tête est en majuscules : "ATELIER MÉCA-PRÉCISION" en en-tête et "Atelier Méca-Précision SAS" en pied donnent "Atelier Méca-Précision SAS". Aucun doute à signaler.
- Si une enseigne commerciale et une personne ou société légale coexistent (par exemple une enseigne en en-tête et "Prénom Nom — Micro-entreprise" avec un SIREN), il s'agit de la même entreprise : renseigne la dénomination légale puis l'enseigne entre parenthèses, par exemple "Lou Huet (STUDIO BOTANICA)". Aucun doute à signaler ; explique le choix dans document_remarks.
- Il n'y a doute que si les noms sont réellement différents sans lien évident (deux sociétés distinctes) : donne alors celui de l'en-tête et signale-le.

REMARQUES (document_remarks)
Note les annotations manuscrites, tampons, textes barrés, incohérences visibles dans le document, et les choix d'interprétation que tu as faits (ex. enseigne et dénomination légale).`;

function toStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      if (obj.type === "object") obj.additionalProperties = false;
      Object.values(obj).forEach(walk);
    }
  };
  walk(json);
  return json;
}

/** Étape 2 : sortie structurée, puis validation Zod (avec 2 relances max si le JSON est invalide). */
export async function extractInvoice(provider: Provider, ocrText: string): Promise<LlmInvoice> {
  const messages: Msg[] = [{ role: "user", text: `Texte OCR de la facture :\n\n${ocrText}` }];
  const jsonSchema = toStrictJsonSchema(LlmInvoice);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const text = await provider.complete(SYSTEM_PROMPT, messages, jsonSchema);

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const result = LlmInvoice.safeParse(parsed);
    if (result.success) return result.data;

    const errors = parsed === undefined ? "JSON invalide" : z.prettifyError(result.error);
    console.warn(`  ↻ sortie non conforme au schéma (essai ${attempt}/3) : ${errors.split("\n")[0]}`);
    messages.push({ role: "assistant", text });
    messages.push({ role: "user", text: `Ta sortie ne respecte pas le schéma :\n${errors}\nCorrige-la sans inventer de valeur.` });
  }
  throw new Error("Le modèle n'a pas produit de sortie conforme après 3 essais.");
}
