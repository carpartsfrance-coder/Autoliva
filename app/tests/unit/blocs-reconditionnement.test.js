/**
 * Tests unitaires — les blocs « pièce reconditionnée » de la fiche produit :
 * le comparatif « Occasion, reconditionné ou neuf ? » (« En moyenne 40 à 60 %
 * moins cher que le neuf »), « Comment nous reconditionnons », « L'échange
 * standard, comment ça marche ? » et la réponse de FAQ « le retour de votre
 * ancienne pièce reste obligatoire ».
 *
 * Lancé par : npm test  (aucune base de données, aucun appel réseau)
 *
 * LE BUG : la fiche écartait ces blocs des pièces neuves et d'occasion avec les
 * mots français « occasion » et « neuf », lus sur l'état AFFICHÉ. Sur une fiche
 * allemande, « Neu » et « Gebraucht » passaient : une pièce neuve y annonçait
 * l'échange standard, le retour obligatoire de l'ancienne pièce et « Im
 * Durchschnitt 40 bis 60 % günstiger als neu ». Les injecteurs HY neufs du
 * 11/12/2026 y seraient passés dès leur traduction. La décision se prend
 * désormais sur l'état FRANÇAIS, avant traduction (blocsReconditionnement,
 * services/etatPiece.js) : la fiche traduite affiche les mêmes blocs.
 *
 * CE QUI CHANGE SUR LA FICHE FRANÇAISE, et seulement ça, sur les 421
 * étiquettes réelles du catalogue (scripts/badges-de.json) :
 * - « Pièce neuve » perd les blocs : le mot « neuf » y manquait ;
 * - « Reconditionné à neuf » les retrouve : le mot « neuf » l'en privait, alors
 *   que sa traduction, « Neu generalüberholt », les gardait.
 */

const test = require('node:test');
const assert = require('node:assert');

const { blocsReconditionnement } = require('../../src/services/etatPiece');
const VOCABULAIRE = require('../../scripts/badges-de.json');

/* La règle du gabarit avant ce correctif, telle qu'elle tournait sur la fiche
   française : catégorie, badge d'état, puis caractéristique « État » (le badge
   à défaut). */
const ancienneRegle = ({ categorie = '', badgeEtat = '', etat = '' }) =>
  !/occasion|\bneuf\b/.test(`${categorie} ${badgeEtat} ${etat || badgeEtat}`.toLowerCase());

const CATEGORIES = [
  'Moteurs', 'Boîtes de vitesses', 'Mécatroniques & calculateurs',
  'Turbos', 'Ponts & différentiels', 'Boîtes de transfert',
];

test('pièces reconditionnées : les blocs restent', () => {
  for (const badgeEtat of [
    'Reconditionné', 'Reconditionnée', 'Reconditionné et testé sur banc',
    'Reconditionnée · Échange standard', 'Échange standard',
    'Reconditionné à neuf',
    /* Un composant neuf ne fait pas une pièce neuve. */
    'Distribution neuve incluse', 'Roulements & joints neufs',
    /* Sans état saisi : le catalogue est d'abord reconditionné. */
    '',
  ]) {
    assert.equal(blocsReconditionnement({ categorie: 'Moteurs', badgeEtat }), true, `« ${badgeEtat} »`);
  }
  assert.equal(blocsReconditionnement(), true, 'appel sans argument');
});

test('pièces neuves et d’occasion : pas de blocs', () => {
  for (const badgeEtat of [
    'Neuf', 'NEUF', 'Neuf OEM', 'Pièce neuve', 'Moteur neuf', "Moteur neuf d'origine",
    'Occasion', 'Occasion contrôlée', 'Occasion — testé sur banc',
    /* Comme avant : « occasion » l'emporte, et « comme neuf » reste écarté. */
    'Occasion reconditionnée', 'Comme neuf',
  ]) {
    assert.equal(blocsReconditionnement({ categorie: 'Moteurs', badgeEtat }), false, `« ${badgeEtat} »`);
  }
  /* La caractéristique « État » compte autant que le badge… */
  assert.equal(blocsReconditionnement({ categorie: 'Turbos', badgeEtat: 'Garantie 12 mois', etat: 'Neuf' }), false);
  assert.equal(blocsReconditionnement({ categorie: 'Turbos', etat: 'Occasion' }), false);
  /* … et la catégorie, comme avant. */
  assert.equal(blocsReconditionnement({ categorie: "Moteurs d'occasion", badgeEtat: 'Testé' }), false);
});

test('vocabulaire réel : la fiche française ne change que pour « Pièce neuve » et « Reconditionné à neuf »', () => {
  const etiquettes = Object.keys(VOCABULAIRE);
  assert.ok(etiquettes.length >= 300, `vocabulaire tronqué : ${etiquettes.length} étiquettes`);
  const changees = new Set();
  for (const categorie of CATEGORIES) {
    for (const badgeEtat of etiquettes) {
      if (blocsReconditionnement({ categorie, badgeEtat }) !== ancienneRegle({ categorie, badgeEtat })) {
        changees.add(badgeEtat);
      }
    }
  }
  assert.deepStrictEqual([...changees].sort(), ['Pièce neuve', 'Reconditionné à neuf']);
});
