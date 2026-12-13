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

## Google Shopping Royaume-Uni

Flux : `https://autoliva.com/google-merchant-feed-en.xml` (404 tant que
`SITE_ANGLAIS` n'est pas posé). À déclarer dans Merchant Center comme source
de données, pays de vente **Royaume-Uni**, langue **anglais**, devise
**EUR** : les prix restent en euros comme sur le site, Merchant Center les
convertit en livres à l'affichage.

- Seules les fiches traduites en anglais y entrent ; lien vers `/en/produits/…`.
- Port : zone « Royaume-Uni » des classes d'expédition, transport 3 à 5 jours.
- Prix : avec `EXPORT_UK_ACTIF=1`, pièce et port **HT**, exactement ce que la
  page de paiement facture vers la Grande-Bretagne ; sinon TTC.
- Exclus : marchandise ≤ 135 £ (refusée au paiement) et, tant que
  `FLUX_UK_AVEC_CONSIGNE=1` n'est pas posé, les **échanges standard** : le
  retour de l'ancienne pièce depuis le Royaume-Uni passe la douane, à valider
  (déclaration, TVA à l'import, frais du transporteur) avant d'en faire la
  publicité.

Le bilan de chaque construction s'écrit dans les logs Render
(`[google-merchant-feed-en] … articles sur … fiches`).

## Ce qui reste à décider, hors code

- **TVA et douane — codé, éteint par défaut (`EXPORT_UK_ACTIF=1`).**
  Voir `services/exportRoyaumeUni.js`. Interrupteur éteint : rien ne change
  (TTC, comme avant). Allumé, pour une livraison en **Grande-Bretagne** :
  - prix payé **HT** : la TVA française (20/120) est retirée des lignes au
    taux normal et du port (art. 262 I du CGI) ; les lignes sous marge gardent
    leur prix. Le client paie la TVA britannique (20 %) et les droits
    éventuels au transporteur à la livraison (DAP) ; c'est annoncé sur la
    fiche, l'étape livraison et le paiement ;
  - commandes de **135 £ ou moins** refusées (au-dessous, la TVA britannique
    doit être facturée par le vendeur, immatriculé au Royaume-Uni). Seuil :
    valeur HT des pièces ≤ `UK_SEUIL_TVA_EUR` (165 € par défaut) ;
  - **consigne encaissée** à la commande : acceptée. Hors TVA, elle
    s'ajoute telle quelle au total HT et se rembourse au retour de
    l'ancienne pièce, comme en France ;
  - **Irlande du Nord** (codes postaux BT) : ni export ni zone Royaume-Uni,
    TVA française normale comme une vente vers l'UE ;
  - la commande porte `vat.export: true` et la mention légale. Facture PDF,
    export comptable (régime `export`, TVA 0), marge, fiche admin, page
    client et e-mails la traitent en HT.
  **À faire valider par l'expert-comptable avant d'allumer**, ainsi que la
  preuve d'exportation (suivi UPS + déclaration export du transporteur).
  Droits de douane : selon le code exact (8708.40 : 0 à 4 %) et l'origine
  (0 % si origine UE prouvée, accord de commerce et de coopération).
- **Pages légales.** CGV, rétractation et confidentialité pour un client
  britannique relèvent du Consumer Contracts Regulations 2013, du Consumer
  Rights Act 2015 et du UK GDPR. Les brouillons traduits ne suffisent pas :
  faire relire par un juriste, puis `marquer-relu-en.js --type legal`.
  Tant qu'elles ne sont pas relues, `/en/legal/…` renvoie vers la version
  française.
- **Frais de port — zone « Royaume-Uni » ajoutée.** Champ « Royaume-Uni »
  dans Admin → Classes d'expédition (saisi TTC comme les autres zones). Vide :
  le prix Europe s'applique, comme avant. Coûts UPS Standard relevés sur
  Jumingo le 11/12/2026, HT, sans la remise première commande : aller
  Rognac → Birmingham (dépôt en point relais) et retour de l'ancienne pièce
  Birmingham → Rognac (enlèvement chez le client, étiquette prépayée comme
  promis sur la fiche). Prix conseillé = aller + retour + 20 €, multiplié
  par 1,2 car le prix est saisi TTC et la TVA est retirée au paiement :

  | Colis | Aller | Retour (enlèvement) | Le client paie (HT) | À saisir (TTC) |
  |---|---|---|---|---|
  | Calculateur, 2 kg 10×10×10 | 24,15 € | 41,49 € | 85,83 € | 103 € |
  | Mécatronique, 10 kg 28×28×28 | 38,56 € | 55,90 € | 115,00 € | 138 € |
  | Différentiel, boîte de transfert, 15 kg 30×30×30 | 46,23 € | 63,57 € | 130,00 € | 156 € |
  | Boîte de vitesses, 40 kg 60×40×40 | 127,42 € (enlèvement seul) | 140,76 € | 288,33 € | 346 € |

  Ces prix incluent le retour : ils valent pour les pièces en échange
  standard. Une classe qui sert aussi à des pièces vendues sans échange
  ferait payer un retour qui n'a pas lieu (aller + 20 € seulement : 53 €,
  71 €, 80 €, 177 €). Moteurs : palette, sur devis.
  Boîte de vitesses sur palette (demi-palette 80×60×70, 80 kg, non
  gerbable) : Jumingo n'a que de l'express vers le Royaume-Uni, FedEx
  Economy 628,54 € à l'aller et 652,10 € au retour, soit environ 1 300 € HT
  de port. À remplacer par un devis de messagerie palette (groupage) avant
  de vendre des boîtes en Grande-Bretagne.
  Le retour de l'ancienne pièce est une importation dans l'UE : la déclarer
  comme pièce usagée renvoyée pour reconditionnement, et voir avec le
  comptable la TVA à l'import (autoliquidée sur la déclaration de TVA).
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
