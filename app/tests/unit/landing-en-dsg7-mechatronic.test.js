'use strict';

/* Landing ANGLAISE « DSG7 mechatronic » (test Pays-Bas / Belgique, nov. 2026) :
 * URL servie avant le 301 /en/*, source du lead branchée partout, page 100 %
 * anglaise et promesses conformes aux décisions de Killian. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ctrl = require('../../src/controllers/dsg7MechatronicEnController');
const { LANDING_PATH, FORM_ACTION, CAPTURE_SOURCE, OFFER, normalizePhoneIntl, normalizeVin } = ctrl._internal;

const lire = (rel) => fs.readFileSync(path.join(__dirname, '../../src', rel), 'utf8');

test('URL et routes déclarées AVANT la redirection 301 de /en/*', () => {
  assert.strictEqual(LANDING_PATH, '/en/dsg7-mechatronic');
  assert.strictEqual(FORM_ACTION, '/en/dsg7-mechatronic/quote');
  const app = lire('app.js');
  const route = app.indexOf("'/en/dsg7-mechatronic'");
  const catchall = app.indexOf("app.use('/en', (req, res)");
  assert.ok(route > 0 && catchall > 0 && route < catchall, 'la landing doit passer avant le 301 /en');
  assert.ok(app.includes("app.post('/en/dsg7-mechatronic/quote'"));
});

test('source du lead déclarée dans le modèle, le back-office, les relances et Google Ads', () => {
  assert.strictEqual(CAPTURE_SOURCE, 'landing_dsg7_en');
  const fichiers = [
    'models/AbandonedCart.js',
    'controllers/abandonedCartAdminController.js',
    'jobs/sendAbandonedCartReminders.js',
    'services/leadWork.js',
    'services/leadResume.js',
    'services/ringoverContact.js',
    'services/googleAdsConversionSync.js',
    'views/admin/cart-activity.ejs',
  ];
  for (const f of fichiers) {
    const src = lire(f);
    assert.ok(src.includes("'landing_dsg7_en'") || src.includes('landing_dsg7_en:'), f);
  }
});

test('offre : prix de la fiche FR, livraison offerte NL/BE, programmée au VIN, garantie 2 ans', () => {
  assert.strictEqual(OFFER.priceTtc, 1290);
  assert.strictEqual(OFFER.priceHt, 1075);
  assert.strictEqual(OFFER.deposit, 99);
  assert.strictEqual(OFFER.warrantyYears, 2);
  const view = lire('views/landing-en/dsg7-mechatronic.ejs');
  assert.ok(view.includes('Free delivery to NL &amp; BE'));
  assert.ok(view.includes('Programmed using your VIN'));
  assert.ok(view.includes('No cloning or additional coding'));
  assert.ok(view.includes('prepaid return label'), 'retour de l’ancienne pièce gratuit (décision du 29/11)');
  assert.ok(view.includes('transport costs in both directions'), 'garantie : pièce + transports');
});

test('page autonome en anglais : ni header/footer FR, ni « Made in China », ni Royaume-Uni', () => {
  const view = lire('views/landing-en/dsg7-mechatronic.ejs');
  assert.ok(!view.includes("include('../partials/header')"));
  assert.ok(!view.includes("include('../partials/footer')"));
  assert.ok(!/made in china/i.test(view + lire('controllers/dsg7MechatronicEnController.js')));
  assert.ok(!/United Kingdom|\bUK\b/.test(view));
});

test('banc de test : on ne promet qu’un test fonctionnel des électrovannes', () => {
  const txt = lire('views/landing-en/dsg7-mechatronic.ejs') + lire('controllers/dsg7MechatronicEnController.js');
  assert.ok(!/pressure test|hydraulic pressure|electronic checks/i.test(txt));
  assert.ok(/activat\w+ each solenoid/i.test(txt));
});

test('téléphone : numéros locaux NL/BE convertis au format international', () => {
  assert.strictEqual(normalizePhoneIntl('06 12 34 56 78', 'nl'), '+31612345678');
  assert.strictEqual(normalizePhoneIntl('0470 12 34 56', 'be'), '+32470123456');
  assert.strictEqual(normalizePhoneIntl('+31 6 1234 5678', 'nl'), '+31612345678');
  assert.strictEqual(normalizePhoneIntl('0031612345678', 'other'), '+31612345678');
  assert.strictEqual(normalizePhoneIntl('', 'nl'), '');
});

test('VIN : espaces et tirets retirés, majuscules', () => {
  assert.strictEqual(normalizeVin(' wvw zzz-auzfw123456 '), 'WVWZZZAUZFW123456');
});

test('accusé de réception client en anglais, avec la référence', () => {
  const html = ctrl.buildAckEmailHtml({ firstName: 'Jan', quoteRef: 'AUT-2026-11-ABC123', vin: 'WVWZZZAUZFW123456', countryLabel: 'Netherlands' });
  assert.ok(html.includes('lang="en"'));
  assert.ok(html.includes('Hello Jan,'));
  assert.ok(html.includes('AUT-2026-11-ABC123'));
  assert.ok(!/Bonjour|devis/.test(html));
});
