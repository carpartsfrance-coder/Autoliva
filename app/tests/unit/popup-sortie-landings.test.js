/**
 * Tests unitaires — le popup « code promo » (intention de sortie) n'apparaît
 * JAMAIS sur les landings de demande de devis (décision du 30/11/2026 : il
 * faisait fuir les visiteurs venus d'une annonce pour remplir le formulaire).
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
    ...locals,
  });
}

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

test('le popup reste servi sur le reste du site', async () => {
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
