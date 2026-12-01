'use strict';

/**
 * Copies distrimotor REFAITES (SKU « DM- »).
 *
 * ── Pourquoi (demande de Killian du 01/12/2026) ──────────────────────────────
 *
 * Les 6 327 fiches DM- sont des copies mot pour mot de distrimotor.com : leur
 * texte n'est jamais affiché, elles sortent de Google (règle de préfixe, décision
 * du 14/09/2026) et du flux Merchant. Killian veut qu'elles apparaissent pour
 * concurrencer Distrimotor sur ses meilleures ventes, une fois REFAITES : texte
 * à nous, bon état (neuf ou reconditionné), vraie photo, prix sous le leur.
 *
 * Une fiche refaite garde son SKU (les commandes et Google Ads le connaissent) ;
 * on l'inscrit dans listes/dm-refaites.txt, une ligne par SKU (« # » =
 * commentaire). Pour le site, elle redevient alors une fiche ordinaire :
 *   - claimFilter.familleDuSku ne la classe plus « DM » → sa description
 *     s'affiche et elle peut entrer dans le flux Merchant ;
 *   - seoIndexPolicy ne lui applique plus la règle de préfixe DM- ;
 *   - le générateur de la politique d'indexation accepte de la rouvrir
 *     (listes/products-fr-rouverts.tsv) si elle figure dans la liste du plan.
 * Retirer le SKU de la liste la renvoie dans la famille DM, d'un coup.
 */

const fs = require('fs');
const path = require('path');

const FICHIER = path.join(__dirname, '..', 'data', 'seo', 'listes', 'dm-refaites.txt');
const PREFIXE = 'DM-';

function normaliser(sku) {
  return String(sku || '').trim().toUpperCase();
}

/* Texte de la liste → ensemble de SKU DM- (les autres lignes sont ignorées). */
function lire(texte) {
  const skus = new Set();
  for (const ligne of String(texte || '').split(/\r?\n/)) {
    const sku = normaliser(ligne.replace(/#.*$/, ''));
    if (sku && sku.startsWith(PREFIXE)) skus.add(sku);
  }
  return skus;
}

const SKUS = lire(fs.existsSync(FICHIER) ? fs.readFileSync(FICHIER, 'utf8') : '');

/** La fiche est-elle une copie DM- refaite (donc traitée comme une fiche ordinaire) ? */
function estRefaite(sku, skus = SKUS) {
  const s = normaliser(sku);
  return s.startsWith(PREFIXE) && skus.has(s);
}

module.exports = { FICHIER, PREFIXE, lire, estRefaite, nombre: () => SKUS.size };
