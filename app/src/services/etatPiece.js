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

/* ─── Blocs « pièce reconditionnée » de la fiche ─────────────────────────────
   Le comparatif « Occasion, reconditionné ou neuf ? » (« En moyenne 40 à 60 %
   moins cher que le neuf »), « Comment nous reconditionnons », « L'échange
   standard, comment ça marche ? » et la réponse de FAQ « le retour de votre
   ancienne pièce reste obligatoire » ne vont qu'aux pièces reconditionnées :
   ni aux pièces d'occasion, ni aux pièces neuves (commit 380c5dd, 01/07/2026).

   La fiche les écartait sur l'état AFFICHÉ, avec les seuls mots français
   « occasion » et « neuf ». Sur une fiche traduite, « Gebraucht », « Neu » ou
   « New » passaient : une pièce neuve annonçait l'échange standard et le
   retour obligatoire de l'ancienne pièce. On lit donc le FRANÇAIS saisi au
   back-office (catégorie, badge d'état, caractéristique « État »), avant
   traduction : la fiche allemande ou anglaise affiche les mêmes blocs que la
   française.

   Ce qui écarte les blocs :
   - « occasion » dans la catégorie ou l'état, comme avant (« Occasion
     reconditionnée » comprise) ;
   - une pièce neuve, quelle que soit la tournure (estPieceNeuve) : « Pièce
     neuve » passait, faute du mot « neuf » ;
   - le mot « neuf » ailleurs, comme avant (« Comme neuf »), sauf sur une pièce
     reconditionnée : « Reconditionné à neuf » perdait ses blocs en français
     alors que sa traduction, « Neu generalüberholt », les gardait.
   Mêmes mots que le garde des traductions (scripts/fix-badges-de.js, etatFr). */
const RX_RECONDITIONNEE = /reconditionn|echange standard|renovation/;

/** Les blocs « pièce reconditionnée » vont-ils à cette fiche ? Textes français. */
function blocsReconditionnement({ categorie, badgeEtat, etat } = {}) {
  const tout = [categorie, badgeEtat, etat]
    .map((v) => sansAccents(typeof v === 'string' ? v : '').toLowerCase())
    .join(' ');
  if (/occasion/.test(tout)) return false;
  if (estPieceNeuve(badgeEtat) || estPieceNeuve(etat)) return false;
  if (/\bneuf\b/.test(tout) && !RX_RECONDITIONNEE.test(tout)) return false;
  return true;
}

module.exports = {
  blocsReconditionnement,
  etatDepuisTexte,
  estPieceNeuve,
  sansAccents,
};
