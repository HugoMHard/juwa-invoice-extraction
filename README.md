# Extraction de factures : pipeline (B1) et interface (B2)

```
PDF ──► lecture OCR (Gemini) ──► texte (markdown) ──► LLM en sortie structurée (schéma JSON) ──► Zod ──► contrôles en code ──► JSON ──► interface
```

## Setup (moins de 5 minutes)

Prérequis : Node.js 20 ou plus, et une clé API Gemini gratuite ([aistudio.google.com/apikey](https://aistudio.google.com/apikey)).

```bash
git clone git@github.com:HugoMHard/juwa-invoice-extraction.git
cd juwa-invoice-extraction
npm install
cp .env.example .env        # puis renseigner GEMINI_API_KEY dans .env (jamais commité)
npm run extract             # traite invoices/*.pdf, affiche le résultat dans le terminal (B1)
npm run dev                 # interface sur http://localhost:5173 (B2)
```

- **Voir l'interface sans clé API :** les résultats des 4 factures d'exemple sont déjà dans le dépôt (`web/public/data/`). `npm install` puis `npm run dev` suffisent.
- **Traiter un autre document :** `npm run extract -- chemin/vers/facture.pdf`, puis recharger l'interface.
- **Vérifier le typage :** `npm run typecheck`.

## B1 · Le pipeline (`pipeline/`)

| Étape | Fichier | Rôle |
|---|---|---|
| 1. OCR | `gemini.ts` | Le modèle lit le PDF comme une image : il fonctionne sur les scans et sur les PDF dont la couche texte est corrompue (facture 4). Le résultat est mis en cache dans `out/`. |
| 2. Sortie structurée | `gemini.ts` | Le LLM reçoit le texte et un schéma JSON strict (généré depuis Zod). Pour chaque champ, il rend la valeur, **l'extrait du texte d'où elle vient** et un **doute** éventuel. Si la sortie est invalide : 2 relances maximum, avec l'erreur. |
| 3. Validation | `schema.ts` | Zod valide la sortie du LLM, puis le JSON final. |
| 4. Contrôles | `checks.ts` | Contrôles **déterministes, en code** (pas un second LLM). |

**Les contrôles de l'étape 4 :**
- **Ancrage :** chaque valeur doit se retrouver dans le texte lu. Sinon elle peut avoir été inventée : `value: null` et un avertissement.
- **Doute du modèle :** `value: null`, la lecture proposée va dans `candidate` et le champ passe « à vérifier ».
- **Arithmétique :** quantité × prix unitaire = total de la ligne, somme des lignes = HT, HT × taux = TVA, HT + TVA = TTC. Une incohérence **ne vide pas** la valeur (elle a bien été lue, c'est peut-être le document qui est faux) mais la marque « à vérifier ».

**Règle :** une valeur non lisible de façon fiable vaut `null`, avec un avertissement explicite. Jamais une valeur inventée.

### Le schéma de sortie

Chaque champ a la même forme, ce qui rend l'incertitude et la traçabilité systématiques :

```jsonc
{
  "value": 1944,                 // null si non fiable
  "status": "fiable",            // "fiable" | "a_verifier" | "illisible"
  "candidate": null,             // lecture proposée mais douteuse
  "evidence": "4 | 486,00 € | 1 944,00 €", // passage du document (traçabilité)
  "warnings": []
}
```

Au niveau de la facture : `source` (fichier, pages, modèles, date), `status` global, `lines[]`, `totals`, la liste `warnings[]` (avec le chemin du champ concerné), `document_remarks` (annotations manuscrites, tampons) et `ocr_text`.

## B2 · L'interface (`web/`)

Une seule page en React et TypeScript, qui lit les JSON produits par le pipeline (`web/public/data/`).
- **Disposition d'une facture papier** : fournisseur en haut à gauche, numéro et date en haut à droite, lignes au centre, totaux en bas à droite. On sait où regarder.
- **Incertitude visible** :
  - le neutre veut dire fiable ;
  - l'**orange** veut dire à vérifier ;
  - le **rouge pointillé** veut dire non lisible.

  Chaque statut est aussi indiqué par une icône, pas seulement par la couleur. Un bandeau en haut liste les points à vérifier, et un clic mène au champ concerné.
- **Traçabilité** : un clic sur une valeur affiche le passage du document d'où elle vient, à côté du PDF d'origine.

## Choix du modèle : Gemini

- **Gratuit pour le test** : la clé Google AI Studio ne demande pas de carte bancaire. Sur ce palier gratuit, Google peut utiliser les données envoyées : à ne pas utiliser avec de vraies factures. Ici les 4 factures sont fictives.
- **Un seul modèle** lit le PDF (vision) puis produit une **sortie structurée** sur schéma JSON.
- **Pour un client réel** : passer en offre payante (données non utilisées pour l'entraînement) ou prendre un modèle hébergé dans l'UE (Mistral, Azure OpenAI en région UE). Seul `pipeline/gemini.ts` change.
- **Modèles configurables** dans `.env`. En production, on figerait une version datée et on relancerait un jeu de test avant chaque changement.

## Limites connues

- La lecture OCR ne fournit pas de score de confiance par caractère. La fiabilité repose sur l'ancrage, les doutes du modèle et l'arithmétique. Une erreur de lecture cohérente partout (même chiffre mal lu à deux endroits) pourrait passer.
- L'ancrage des textes (fournisseur, désignations) se fait par recouvrement de mots, il est moins strict que pour les nombres.
- Une seule devise (EUR) est gérée dans l'affichage.
