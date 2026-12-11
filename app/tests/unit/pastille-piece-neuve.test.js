/**
 * Tests unitaires — la pastille « 40 à 60 % moins cher que le neuf » et les
 * pièces neuves.
 *
 * Lancé par : npm test  (aucune base de données, aucun appel réseau)
 *
 * LE BUG VÉCU : le 11/12/2026, plusieurs centaines d'injecteurs NEUFS (marque
 * HY, fournisseur Hongyi, SKU NEUF-INJ-HY-…, état « Neuf ») sont publiés. Sous
 * leur prix, la pastille verte promettait « 40 à 60 % moins cher que le neuf »,
 * juste sous le titre « Injecteur neuf ». La pastille est l'argument des
 * pièces reconditionnées et d'occasion : elle disparaît désormais d'une pièce
 * neuve (estPieceNeuve, services/etatPiece.js).
 *
 * LE RISQUE INVERSE : faire disparaître l'argument d'une pièce refaite. « Neuf »
 * apparaît aussi dans « Reconditionné à neuf », dans sa traduction allemande
 * « Neu generalüberholt », et dans les composants neufs d'une pièce refaite
 * (« Culasse neuve renforcée », « Neue Lager »). Ces tests verrouillent les deux
 * sens, sur le vocabulaire réel du catalogue (scripts/badges-de.json).
 */

const test = require('node:test');
const assert = require('node:assert');

const { estPieceNeuve, etatDepuisTexte } = require('../../src/services/etatPiece');
const { etatFr, etatDe } = require('../../scripts/fix-badges-de');
const VOCABULAIRE = require('../../scripts/badges-de.json');

test('une pièce neuve ne porte pas la pastille, quelle que soit la casse ou la langue', () => {
  for (const etat of ['Neuf', 'neuf', 'NEUF', '  Neuf  ']) {
    assert.equal(estPieceNeuve(etat), true, `« ${etat} » (injecteurs HY du 11/12/2026)`);
  }
  /* Les fiches traduites affichent l'état traduit. */
  for (const etat of ['New', 'NEW', 'Neu', 'neu', 'Neuteil']) {
    assert.equal(estPieceNeuve(etat), true, `« ${etat} »`);
  }
});

test('les étiquettes « neuf » du catalogue, en français et en allemand', () => {
  for (const etat of [
    'Neuf OEM', 'Neu OEM', 'Pièce neuve', 'Moteur neuf', 'Neuer Motor',
    "Moteur neuf d'origine", 'Neuer Originalmotor', 'Injecteur neuf',
    'Neuf · Garantie 12 mois', 'Brand new', 'New OEM',
  ]) {
    assert.equal(estPieceNeuve(etat), true, `« ${etat} »`);
  }
});

test('les pièces reconditionnées et d’occasion gardent la pastille', () => {
  for (const etat of [
    'Reconditionné', 'Reconditionnée · Échange standard', 'Reconditionné et testé sur banc',
    'Échange standard', 'Occasion', 'Occasion contrôlée',
    'Generalüberholt', 'Im Austausch', 'Gebraucht',
    'Reconditioned', 'Remanufactured', 'Refurbished', 'Used', 'Exchange unit',
  ]) {
    assert.equal(estPieceNeuve(etat), false, `« ${etat} »`);
  }
});

test('« à neuf » n’est pas « neuf »', async (sub) => {
  await sub.test('reconditionné à neuf, dans les deux langues', () => {
    assert.equal(estPieceNeuve('Reconditionné à neuf'), false);
    assert.equal(estPieceNeuve(VOCABULAIRE['Reconditionné à neuf']), false,
      `sa traduction allemande, « ${VOCABULAIRE['Reconditionné à neuf']} »`);
  });

  await sub.test('une pièce qui a servi, comparée au neuf', () => {
    for (const etat of ['Remis à neuf', 'Remise à neuf', 'Comme neuf', 'État neuf', 'Like new', 'As new', 'Wie neu', 'Neuwertig']) {
      assert.equal(estPieceNeuve(etat), false, `« ${etat} »`);
    }
  });
});

test('un composant neuf ne fait pas une pièce neuve', () => {
  /* Cartes des moteurs refaits : le mot « neuf » y qualifie une partie de la
     pièce. Au milieu de l'étiquette, au pluriel, ou suivi de « inclus ». */
  for (const etat of [
    'Culasse neuve renforcée', 'Distribution neuve incluse', 'Distribution neuve montée à la pose conseillée',
    'Roulements neufs', "Capteurs d'huile neufs inclus", 'Neue Lager', 'Neue Ölsensoren inklusive',
    'New timing kit included',
  ]) {
    assert.equal(estPieceNeuve(etat), false, `« ${etat} »`);
  }
});

test('sans état lisible, la pastille reste', () => {
  for (const etat of ['', '   ', null, undefined, 42, 'Garantie 12 mois', 'Garantie neuf mois', 'Neutral', 'neun Monate']) {
    assert.equal(estPieceNeuve(etat), false, JSON.stringify(etat));
  }
});

test('vocabulaire réel du catalogue : jamais un reconditionné ni une occasion lus « neuf »', () => {
  /* scripts/badges-de.json : les pastilles, états et cartes du catalogue, et
     leur allemand. L'état de chaque libellé est relu par le garde-fou de
     traduction (scripts/fix-badges-de.js). */
  let lus = 0;
  for (const [fr, de] of Object.entries(VOCABULAIRE)) {
    for (const [libelle, etat] of [[fr, etatFr(fr)], [de, etatDe(de)]]) {
      if (etat !== 'reconditionné' && etat !== 'occasion') continue;
      lus += 1;
      assert.equal(estPieceNeuve(libelle), false, `« ${libelle} » (${etat}) perdrait sa pastille`);
    }
  }
  /* 42 libellés reconditionnés ou d'occasion le 11/12/2026. */
  assert.ok(lus >= 30, `vocabulaire vide ou illisible (${lus} libellés)`);
});

test('la fiche allemande décide comme la française', () => {
  /* Même pièce, même pastille : « Pièce neuve » → « Neu », « Culasse neuve
     renforcée » → « Neue verstärkte Zylinderkopf ». */
  for (const [fr, de] of Object.entries(VOCABULAIRE)) {
    assert.equal(estPieceNeuve(de), estPieceNeuve(fr), `« ${fr} » → « ${de} »`);
  }
});

test('la lecture du JSON-LD et de Merchant ne change pas', () => {
  /* estPieceNeuve est une seconde lecture, pour les textes de la fiche.
     L'itemCondition et le flux gardent la leur. */
  assert.equal(etatDepuisTexte('Neuf'), 'new');
  assert.equal(etatDepuisTexte('Reconditionné à neuf'), 'refurbished');
  assert.equal(etatDepuisTexte('Occasion'), 'used');
  assert.equal(etatDepuisTexte('Neu'), '');
});
