/**
 * Tests unitaires — le popup « code promo » (intention de sortie).
 *
 * Décisions de Killian du 30/11/2026 (il faisait fuir les clients) :
 *   - coupé sur TOUT le site tant que POPUP_SORTIE_ENABLED ≠ on
 *     (res.locals.popupSortieActif, posé dans app.js) ;
 *   - même rallumé, JAMAIS sur les landings de demande de devis.
 *
 * Lancé par : npm test  (aucune base de données, aucun appel réseau)
 *
 * Le partiel est rendu tel qu'il est servi (pied de page de chaque page), avec
 * les variables que lui passe l'application : le chemin sans préfixe de langue
 * (/de/... arrive ici déjà réduit à /...) et, pour le tunnel devis commun,
 * `landing`.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ejs = require('ejs');
const { t } = require('../../src/services/i18n');

const PARTIEL = path.join(__dirname, '../../src/views/partials/exit-intent.ejs');
const MARQUEUR = 'id="exit-intent-popup"';

function rendu(locals) {
  return ejs.renderFile(PARTIEL, {
    t: (cle, params) => t('fr', cle, params),
    lang: 'fr',
    currentUser: null,
    popupSortieActif: true, // les règles par page ; l'interrupteur a son propre test
    ...locals,
  });
}

test('coupé sur tout le site tant que l\'interrupteur n\'est pas posé', async () => {
  for (const chemin of ['/', '/blog', '/contact', '/produits', '/boites-de-vitesses-occasion']) {
    for (const valeur of [false, undefined]) {
      const html = await rendu({ currentPathWithoutLang: chemin, popupSortieActif: valeur });
      assert.ok(!html.includes(MARQUEUR), `le popup est servi sur ${chemin} (popupSortieActif=${valeur})`);
    }
  }
});

test('l\'interrupteur suit POPUP_SORTIE_ENABLED (coupé par défaut)', () => {
  const src = require('fs').readFileSync(path.join(__dirname, '../../src/app.js'), 'utf8');
  const ligne = src.split('\n').find((l) => l.includes('res.locals.popupSortieActif'));
  assert.ok(ligne, 'res.locals.popupSortieActif absent de app.js');
  const calcul = ligne.slice(ligne.indexOf('=') + 1).trim().replace(/;$/, '');
  const evaluer = (v) => {
    const env = v === undefined ? {} : { POPUP_SORTIE_ENABLED: v };
    return new Function('process', `return ${calcul};`)({ env });
  };
  assert.strictEqual(evaluer(undefined), false);
  assert.strictEqual(evaluer(''), false);
  assert.strictEqual(evaluer('off'), false);
  assert.strictEqual(evaluer('on'), true);
  assert.strictEqual(evaluer(' ON '), true);
});

const LANDINGS_DEVIS = [
  '/moteurs',
  '/moteurs-reconditionnes',
  '/boites-vitesse',
  '/boites-vitesse-reconditionnees',
  '/ponts-differentiels',
  '/boites-de-transfert',
  '/suspension-pneumatique',
  '/suspension-pneumatique-camping-car',
  '/transformation-5-places',
  '/devis',
  '/devis/merci',
];

for (const chemin of LANDINGS_DEVIS) {
  test(`pas de popup sur la landing ${chemin}`, async () => {
    const html = await rendu({ currentPathWithoutLang: chemin });
    assert.ok(!html.includes(MARQUEUR), `le popup est servi sur ${chemin}`);
  });
}

test('pas de popup sur une future landing du tunnel devis (variable `landing`)', async () => {
  const html = await rendu({ currentPathWithoutLang: '/nouvelle-landing', landing: { phone: '01' } });
  assert.ok(!html.includes(MARQUEUR));
});

test('rallumé, le popup revient sur le reste du site', async () => {
  for (const chemin of ['/', '/blog', '/contact', '/notre-histoire', '/boites-de-vitesses-occasion']) {
    const html = await rendu({ currentPathWithoutLang: chemin });
    assert.ok(html.includes(MARQUEUR), `le popup a disparu de ${chemin}`);
  }
});

test('un préfixe proche ne suffit pas à masquer le popup', async () => {
  /* « /moteurs » masque /moteurs et /moteurs-reconditionnes, pas une page
     catalogue qui commence par les mêmes lettres. */
  const html = await rendu({ currentPathWithoutLang: '/moteursxyz' });
  assert.ok(html.includes(MARQUEUR));
});
