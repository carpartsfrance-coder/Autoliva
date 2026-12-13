/**
 * Couche anglaise (/en, marché UK) : interrupteurs, indexation, tunnel,
 * e-mails et chaîne de traduction.
 *
 * Deux promesses sont vérifiées ici avant tout :
 *   — sans SITE_ANGLAIS=1, rien d'anglais n'existe (le code part éteint) ;
 *   — une traduction machine non relue n'est jamais déclarée à Google.
 */

const test = require('node:test');
const assert = require('node:assert');

const langues = require('../../src/config/langues');
const politique = require('../../src/services/politiqueAnglais');
const shippingZones = require('../../src/config/shippingZones');
const emailI18n = require('../../src/services/emailI18n');
const translatorEn = require('../../src/services/productTranslatorEn');
const base = require('../../src/services/productTranslator');
const scriptCatalogue = require('../../scripts/translate-catalogue-en');

const ETEINT = {};
const ALLUME = { SITE_ANGLAIS: '1' };
const OUVERT = { SITE_ANGLAIS: '1', EN_INDEXABLE: '1' };

test('interrupteur : sans SITE_ANGLAIS, l\'anglais n\'est pas une langue', () => {
  assert.equal(langues.langueActive('en', ETEINT), false);
  assert.equal(langues.estCalque('en', ETEINT), false);
  assert.equal(langues.langueDuChemin('/en/produits/x', ETEINT), null);
  assert.equal(langues.langueValide('en', ETEINT), 'fr');
  /* L'allemand ne dépend pas de l'interrupteur. */
  assert.equal(langues.estCalque('de', ETEINT), true);
});

test('interrupteur : avec SITE_ANGLAIS=1, /en est une langue calque', () => {
  assert.equal(langues.estCalque('en', ALLUME), true);
  assert.equal(langues.langueDuChemin('/en/produits/x', ALLUME), 'en');
  assert.equal(langues.cheminSansLangue('/en/produits/x', ALLUME), '/produits/x');
  assert.equal(langues.cheminSansLangue('/en', ALLUME), '/');
  assert.equal(langues.localeMollie('en'), 'en_GB');
});

test('indexation : fermée par défaut, et jamais sans relecture', () => {
  const traduite = { translatedAt: new Date() };
  const relue = { translatedAt: new Date(), reviewedAt: new Date() };
  assert.equal(langues.anglaisIndexable(ALLUME), false);
  assert.equal(politique.contenuIndexable(relue, ALLUME), false, 'couche fermée : même relue, rien n\'entre');
  assert.equal(politique.contenuIndexable(traduite, OUVERT), false, 'traduction machine non relue');
  assert.equal(politique.contenuIndexable(relue, OUVERT), true);
  assert.equal(politique.contenuIndexable(relue, { EN_INDEXABLE: '1' }), false, 'site anglais éteint');
});

test('livraison : un visiteur anglais voit le Royaume-Uni en premier', () => {
  const options = shippingZones.countryOptionsFor('en');
  const valeurs = [];
  for (const o of options) {
    if (Array.isArray(o.items)) for (const x of o.items) valeurs.push(x);
    else valeurs.push(o);
  }
  assert.equal(valeurs[0].value, 'Royaume-Uni');
  assert.equal(valeurs[0].label, 'United Kingdom');
  assert.equal(shippingZones.countryLabelFor('GB', 'en'), 'United Kingdom');
  /* La liste française ne bouge pas. */
  const fr = shippingZones.countryOptionsFor('fr');
  const premierFr = Array.isArray(fr[0].items) ? fr[0].items[0] : fr[0];
  assert.notEqual(premierFr.value, 'Royaume-Uni');
});

test('e-mails : traduits en anglais, l\'allemand reste allemand', () => {
  const en = emailI18n.traduireEmail({ subject: 'Confirmation de commande #CP2026-000123', html: '<p>Bonjour,</p>' }, 'en');
  assert.match(en.subject, /^Order confirmation #CP2026-000123/);
  assert.match(en.html, /Hello,/);
  const de = emailI18n.traduireEmail({ subject: 'Confirmation de commande #CP2026-000123' }, 'de');
  assert.match(de.subject, /Bestellbestätigung/);
  assert.equal(emailI18n.langueDe({ order: { lang: 'en' } }), 'en');
});

test('traducteur EN : glossaire britannique, jamais marqué relu', async (t) => {
  const appelOrigine = base._impl.callOpenAI;
  t.after(() => { base._impl.callOpenAI = appelOrigine; });
  let consigne = '';
  base._impl.callOpenAI = async (champs, opts) => {
    consigne = opts.systemPrompt;
    return { name: 'Reconditioned DSG7 DQ200 gearbox', seo: { metaTitle: 'x'.repeat(80), metaDescription: 'ok' } };
  };
  const en = await translatorEn.translateProduct(
    { name: 'Boîte DSG7 DQ200 reconditionnée', seo: { metaTitle: 'Boîte DSG7', metaDescription: 'd' } },
    { apiKey: 'test', now: new Date('2026-12-11T00:00:00Z') },
  );
  assert.match(consigne, /BRITANNIQUE/);
  assert.match(consigne, /gearbox/);
  assert.equal(en.slug, 'reconditioned-dsg7-dq200-gearbox');
  assert.equal(en.reviewedAt, null);
  assert.equal(en.translatedBy, 'openai:gpt-4o-mini');
  assert.ok(en.seo.metaTitle.length <= base.MAX_META_TITRE);
  assert.ok(en.sourceHash);
});

test('traducteur EN : un titre anglais ne promet jamais plus que le français', () => {
  const occasion = { name: "Boîte de vitesses d'occasion" };
  assert.match(translatorEn.etatIncoherent({ name: 'Reconditioned gearbox' }, occasion), /reconditionné/);
  assert.match(translatorEn.etatIncoherent({ name: 'New gearbox' }, occasion), /neuf/);
  assert.equal(translatorEn.etatIncoherent({ name: 'Used gearbox' }, occasion), '');
  assert.equal(translatorEn.etatIncoherent({ name: 'Used gearbox' }, { name: 'Boîte reconditionnée' }), '');
  // « New » d'un nom de modèle ou de marque n'est pas un état.
  const recond = { name: 'Boîte de vitesses reconditionnée Volkswagen New Beetle 1.4', badges: { condition: 'Reconditionnée · Échange standard' } };
  assert.equal(translatorEn.etatIncoherent({ name: 'Reconditioned Volkswagen New Beetle 1.4 gearbox' }, recond), '');
  assert.equal(translatorEn.etatIncoherent({ name: 'Volkswagen NEW / Škoda Fabia II BSW engine — used' }, occasion), '');
  assert.equal(translatorEn.etatIncoherent({ name: 'Used New Holland T6 injector' }, occasion), '');
  assert.match(translatorEn.etatIncoherent({ name: 'New Volkswagen New Beetle gearbox' }, recond), /neuf/, 'un vrai « new » reste détecté');
});

test('script catalogue : dry-run de 10 par défaut, --estimate n\'écrit jamais', () => {
  const defaut = scriptCatalogue.lireOptions(['node', 'x']);
  assert.equal(defaut.dryRun, true);
  assert.equal(defaut.apply, false);
  assert.equal(defaut.limit, 10);
  const estimation = scriptCatalogue.lireOptions(['node', 'x', '--estimate', '--apply']);
  assert.equal(estimation.apply, false);
  assert.equal(estimation.limit, 0);
  assert.deepEqual(scriptCatalogue.filtreAFaire(defaut), { 'localizations.en.translatedAt': { $in: [null, undefined] }, isPublished: true });
  const cout = translatorEn.estimerCout({ entree: 1e6, sortie: 1e6 }, 'gpt-4o-mini');
  assert.ok(Math.abs(cout - 0.75) < 1e-9);
});

test('relecture : nominative, page par page, jamais tout un type', () => {
  const relu = require('../../scripts/marquer-relu-en');
  const o = (...a) => relu.verifier(relu.lireOptions(['node', 'x', ...a]));
  assert.match(o('--type', 'products', '--par', 'A B'), /--ids/);
  assert.match(o('--type', 'products', '--ids', 'x'), /--par/);
  assert.match(o('--ids', 'x', '--par', 'A B'), /--type/);
  assert.equal(o('--type', 'legal', '--ids', 'cgv', '--par', 'Cabinet X'), '');
  assert.equal(o('--etat'), '');
});
