# Extraction de factures : pipeline (B1) et interface (B2)

```
PDF ──► OCR ──► texte (markdown) ──► LLM en sortie structurée (schéma JSON) ──► Zod ──► contrôles en code ──► JSON ──► interface
```

## 1. Installation (une seule fois)

Prérequis : Node.js 20 ou plus, et une clé API d'un des fournisseurs d'IA pris en charge (voir plus bas).

```bash
git clone git@github.com:HugoMHard/juwa-invoice-extraction.git
cd juwa-invoice-extraction
npm install
cp .env.example .env
```

Puis ouvrir `.env` et renseigner **une seule** clé API (jamais commitée : `.env` est ignoré par git). Le fournisseur est déduit de la clé renseignée.

## 2. Lancer

**B1 · Le pipeline** : lit les PDF de `invoices/`, affiche le résultat dans le terminal et écrit les JSON.

```bash
npm run extract
```

**B2 · L'interface** : affiche les résultats sur http://localhost:5173.

```bash
npm run dev
```

- **Voir l'interface sans clé API :** les résultats des 4 factures d'exemple sont déjà dans le dépôt, `npm install` puis `npm run dev` suffisent.
- **Traiter un autre document :** `npm run extract -- chemin/vers/facture.pdf`, puis recharger l'interface.
- **Vérifier le typage :** `npm run typecheck`.
- **Tests hors ligne (aucun appel API) :** `npm test`. Ils vérifient les règles de sûreté (valeur inventée mise à `null`, doute du modèle, erreur de calcul, avoir, format de nombre anglais, date inversée, TVA à 0, devise étrangère) et la reprise sur erreur (quota, délai, clé invalide).

## Fournisseurs d'IA et reprise sur erreur

**Choix du fournisseur.** Une clé renseignée dans `.env` suffit : `MISTRAL_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` ou `GEMINI_API_KEY`. Si plusieurs sont renseignées, la première de cette liste est utilisée, ou celle indiquée par `LLM_PROVIDER`. `OCR_MODEL` et `LLM_MODEL` changent les modèles par défaut. Chaque fournisseur tient dans une fonction de `pipeline/providers.ts` (deux opérations : lire le PDF, produire du JSON structuré). Le reste du pipeline ne change pas.

**L'API est toujours appelée**, pour qu'un test en direct reflète le vrai comportement. Si elle échoue ou ne répond pas sous 20 s (`API_TIMEOUT_S`) :
- **Résultat déjà obtenu pour ce PDF** (dossier `cache/`, identifié par l'empreinte SHA-256 du fichier, donc indépendant du nom) : il est servi tout de suite, et l'interface affiche un bandeau « Résultat du cache » avec sa date.
- **Pas de résultat en cache :** nouvel essai après 20, 40 puis 60 s (limite de débit), puis échec explicite. Une erreur de configuration (clé invalide, modèle inconnu) ou un quota journalier épuisé n'est pas réessayée.

Un résultat n'est écrit dans le cache que s'il a passé la validation du schéma. Un cache illisible est ignoré. Si une facture échoue, le script se termine avec le code 1.

**Confidentialité :** les documents que tu traites (`web/public/pdfs/`, `web/public/data/`, `cache/`) sont ignorés par git, sauf les 4 exemples. Ils ne partent pas sur GitHub par accident.

Statut : le pipeline a été vérifié de bout en bout avec un seul fournisseur. Les trois autres suivent la même interface mais n'ont pas été exécutés avec une clé réelle : leurs modèles par défaut sont à confirmer.

## B1 · Le pipeline (`pipeline/`)

| Étape | Fichier | Rôle |
|---|---|---|
| 1. OCR | `providers.ts` | Le modèle lit le PDF comme une image : il fonctionne sur les scans et sur les PDF dont la couche texte est corrompue (facture 4). Voir « reprise sur erreur » plus haut pour le cache. |
| 2. Sortie structurée | `llm.ts` | Le LLM reçoit le texte et un schéma JSON strict (généré depuis Zod). Pour chaque champ, il rend la valeur, **l'extrait du texte d'où elle vient** et un **doute** éventuel. Si la sortie est invalide : 2 relances maximum, avec l'erreur. |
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

## Passage en production

Pour des factures réelles : prendre l'offre payante du fournisseur (données non utilisées pour l'entraînement) ou un modèle hébergé dans l'UE, figer une version datée du modèle, et relancer un jeu de test avant chaque changement de modèle.

## Limites connues

- Les modèles de langage ne fournissent pas de score de confiance par caractère. La fiabilité repose sur l'ancrage, les doutes du modèle et l'arithmétique. Une erreur de lecture cohérente partout (même chiffre mal lu à deux endroits) pourrait passer.
- L'ancrage des textes (fournisseur, désignations) se fait par recouvrement de mots, il est moins strict que pour les nombres.
- Une seule devise (EUR) est gérée dans l'affichage.
