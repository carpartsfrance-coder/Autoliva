'use strict';

/**
 * État d'une pièce (neuf / reconditionné / occasion) lu dans un texte libre.
 *
 * UNE seule lecture pour la fiche produit (itemCondition du JSON-LD, tiré de la
 * caractéristique « État » ou du badge d'état) et pour les flux Google
 * Merchant : Merchant compare l'état du flux à celui de la page, et deux
 * lectures différentes du même badge finiraient par diverger.
 *
 * Ordre des tests : « reconditionné » l'emporte (« Reconditionné à neuf » est
 * un reconditionné), puis « neuf », puis « occasion ».
 */

function sansAccents(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** 'refurbished' | 'new' | 'used' | '' */
function etatDepuisTexte(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return '';
  const normalized = sansAccents(input).toLowerCase();
  if (/(recondition|refurb|remanufact|echange standard)/.test(normalized)) return 'refurbished';
  if (/(^|\b)(neuf|new)(\b|$)/.test(normalized)) return 'new';
  if (/(^|\b)(occasion|used|utilise)(\b|$)/.test(normalized)) return 'used';
  return '';
}

/* ─── Pièce neuve, pour les mentions affichées ───────────────────────────────
   « 40 à 60 % moins cher que le neuf » s'affichait sous le titre « Injecteur
   neuf » des pièces neuves (injecteurs HY du 11/12/2026, état « Neuf »).
   Cette lecture ne sert qu'aux textes de la fiche : elle ne nourrit ni le
   JSON-LD ni Merchant (etatDepuisTexte ci-dessus). Elle lit l'état AFFICHÉ,
   donc aussi celui des fiches traduites. Textes sans accents, en minuscules.

   « Neuf » qualifie la PIÈCE quand il ouvre ou ferme l'étiquette : « Neuf »,
   « Neuf OEM », « Moteur neuf d'origine », « Pièce neuve », « New », « Brand
   new », « Neu », « Neuer Motor », « Neuteil ». Au milieu ou au pluriel, il
   qualifie un COMPOSANT d'une pièce refaite : « Culasse neuve renforcée »,
   « Roulements neufs », « Neue Lager » (vocabulaire réel du catalogue,
   scripts/badges-de.json). « neue » est donc écarté : sur le catalogue, il ne
   sert qu'à ces listes de composants. */
const MOTS_NEUF = new Set(['neuf', 'neuve', 'new', 'neu', 'neuer', 'neues', 'neuteil']);
/* Ignorés en fin d'étiquette : « Neuf OEM », « Moteur neuf d'origine ». */
const QUALIFICATIFS_FINAUX = new Set(['oem', 'origine', 'original', 'd']);
/* Ce qui l'emporte sur « neuf » : la pièce a déjà servi. « Reconditionné à
   neuf » est un reconditionné ; sa traduction allemande, « Neu
   generalüberholt », aussi. */
const RX_DEJA_SERVI = /(recondition|refurb|remanufact|\brebuilt\b|echange standard|\bexchange\b|renovation|uberholt|austausch|instandgesetzt|aufbereitet|occasion|\bused\b|second.?hand|gebraucht)/;
/* Une pièce qui a servi, comparée au neuf : « remis à neuf », « comme
   neuf », « état neuf », « like new », « wie neu », « neuwertig ». */
const RX_COMME_NEUF = /\b(a|comme|etat)[\s-]+neuf\b|\b(like|as)[\s-]+new\b|\bwie[\s-]+neu\b|neuwertig/;
/* Un composant fourni avec la pièce : « Distribution neuve incluse », et sa
   traduction anglaise, qui commence par le mot : « New timing kit included ». */
const RX_COMPOSANT_INCLUS = /\binclu|\binkl|\bincluded\b|\bincluding\b/;

/** L'état affiché (français, anglais ou allemand) dit-il « pièce neuve » ? */
function estPieceNeuve(value) {
  const texte = sansAccents(typeof value === 'string' ? value : '').toLowerCase();
  if (RX_DEJA_SERVI.test(texte) || RX_COMME_NEUF.test(texte) || RX_COMPOSANT_INCLUS.test(texte)) return false;
  const mots = texte.split(/[^a-z0-9]+/).filter(Boolean);
  while (mots.length > 1 && QUALIFICATIFS_FINAUX.has(mots[mots.length - 1])) mots.pop();
  return mots.length > 0 && (MOTS_NEUF.has(mots[0]) || MOTS_NEUF.has(mots[mots.length - 1]));
}

module.exports = {
  etatDepuisTexte,
  estPieceNeuve,
  sansAccents,
};
