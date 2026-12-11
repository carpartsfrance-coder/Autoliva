# Site anglais (/en, marché UK) — mode d'emploi

État au 11 décembre 2026. Branche `bo/site-anglais`.

Le site anglais est **livré éteint**. Le code peut partir en production sans
rien changer : tant que `SITE_ANGLAIS` n'est pas posé, `/en` garde son ancien
301 vers le français et aucun mot d'anglais n'apparaît (ni sélecteur, ni
tunnel, ni e-mails).

## Les deux interrupteurs (variables Render)

| Variable | Effet | Quand la poser |
|---|---|---|
| `SITE_ANGLAIS=1` | Ouvre `/en` : interface, fiches et catégories traduites, blog, panier, paiement (Mollie en `en_GB`), compte, e-mails. Toutes les pages `/en` sont en **noindex** (balise + `X-Robots-Tag`). | Quand le catalogue a une première traduction et que l'on veut tester ou lancer des annonces. |
| `EN_INDEXABLE=1` | Les pages fixes (accueil, catalogue, contact) entrent dans Google. Une fiche, une catégorie, un article ou une page légale n'y entre **que si sa traduction est relue** (`localizations.en.reviewedAt`). | Après relecture d'un premier noyau de pages. |

Aucune traduction machine non relue n'entre dans Google, quel que soit
l'état des interrupteurs (`services/politiqueAnglais.js`, testé dans
`tests/unit/site-anglais.test.js`). Rien n'est bloqué dans `robots.txt` :
Google doit pouvoir lire le noindex.

Pour couper : retirer `SITE_ANGLAIS`. Les URL `/en` repartent en 301 vers le
français, sans redéploiement.

## Traduire le catalogue et le blog

Vocabulaire : anglais **britannique**, un mot par notion
(`scripts/glossary-en.json`, `services/productTranslatorEn.js`) : gearbox,
transfer box, reconditioned, exchange surcharge, basket, postcode,
registration number, V5C logbook. Un titre anglais ne promet jamais plus que
le français (une pièce d'occasion n'est jamais « reconditioned ») : les
fiches en défaut sont refusées, pas écrites.

Fiches et catégories (OpenAI, comme l'allemand) :

```bash
node scripts/translate-catalogue-en.js --estimate          # coût, aucune API appelée
node scripts/translate-catalogue-en.js --limit 10          # essai → tmp/translations-en/
node scripts/translate-catalogue-en.js --apply --limit 200 # écrit en base, non relu
node scripts/translate-catalogue-en.js --type categories --apply
```

Blog (Claude par défaut, comme l'allemand) :

```bash
node scripts/translate-blog-de.js --lang=en               # essai, 3 articles
node scripts/translate-blog-de.js --lang=en --apply --limit=50
```

Pages légales (brouillons, **jamais servis avant relecture**) :

```bash
node scripts/translate-legal-de.js --lang=en --appliquer
```

Ordre de grandeur pour ~6 000 fiches, à confirmer par `--estimate` (calcul
sur les tarifs publics, à ±30 %) : 10 à 50 € avec `gpt-4o-mini`, 150 à 300 €
avec `gpt-4o`. Le blog (~800 articles) en Sonnet : de l'ordre de 100 à 200 €.
Commencer par un lot de 10, relire le fichier produit, puis élargir.

Les nouvelles fiches ne sont **pas** traduites automatiquement en anglais
(le cron horaire `traduireNouveautesDe` reste allemand) : relancer le script
de temps en temps, ou brancher un cron une fois le marché validé.

## Relire, puis ouvrir à Google

La relecture est un geste humain et nominatif, page par page :

```bash
node scripts/marquer-relu-en.js --etat
node scripts/marquer-relu-en.js --type products --ids <id1>,<id2> --par "Prénom Nom" --appliquer
node scripts/marquer-relu-en.js --type legal --ids cgv,mentions-legales,confidentialite --par "Cabinet X" --appliquer
```

Il n'existe pas encore d'écran d'administration pour cette relecture.

## Ce qui reste à décider, hors code

- **TVA et douane.** Le Royaume-Uni est hors UE : une commande britannique
  est aujourd'hui encaissée TTC avec la TVA française
  (`services/reverseCharge.js`, « France ou hors UE → TTC »). Une vente B2C
  au Royaume-Uni relève normalement de l'export HT, et le client paie la TVA
  britannique et les droits à l'import (ou le vendeur, en DDP). Pour les colis
  de plus de 135 £, la TVA est perçue à l'import. Décision comptable à
  prendre avec l'expert-comptable **avant** `SITE_ANGLAIS=1`.
- **Pages légales.** CGV, rétractation et confidentialité pour un client
  britannique relèvent du Consumer Contracts Regulations 2013, du Consumer
  Rights Act 2015 et du UK GDPR. Les brouillons traduits ne suffisent pas :
  faire relire par un juriste, puis `marquer-relu-en.js --type legal`.
  Tant qu'elles ne sont pas relues, `/en/legal/…` renvoie vers la version
  française.
- **Frais de port.** Le Royaume-Uni et l'Irlande sont dans la zone
  « europe » (12,90 € sur la fiche d'essai). Vérifier le tarif réel UPS
  vers le Royaume-Uni, douane comprise. Le retrait en atelier (Click &
  collect) reste proposé aux visiteurs anglais.
- **Téléphone.** Le numéro affiché est français : prévoir une mention
  « international calls » ou un numéro britannique.
- **Google Merchant.** Pas de flux anglais : seul le flux allemand existe.
- **Marché américain.** Non traité ici (dollars, livraison, droits de
  douane) : tester d'abord via des places de marché.

## Limites connues

- Les montants des e-mails gardent le format français (« 120,00 € »), comme
  le site, qui affiche « 890,00 € » en anglais aussi.
- Les mentions légales des e-mails citent le droit français.
- Les sitemaps ne contiennent aucune URL anglaise. À ajouter quand des pages
  relues existeront (`politiqueAnglais.contenuIndexable`).
