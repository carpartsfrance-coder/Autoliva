'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const uk = require('../../src/services/exportRoyaumeUni');
const { resolveZone } = require('../../src/config/shippingZones');
const { priceForZone } = require('../../src/services/shippingPricing');
const accounting = require('../../src/services/accountingService');

function avecEnv(vars, fn) {
  const avant = {};
  for (const k of Object.keys(vars)) { avant[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally {
    for (const k of Object.keys(vars)) { if (avant[k] == null) delete process.env[k]; else process.env[k] = avant[k]; }
  }
}

const boite = (ttc, recup = true) => ({ unitPriceCents: ttc, quantity: 1, lineTotalCents: ttc, vatRecoverable: recup });

test('zone de port : Grande-Bretagne à part, Irlande du Nord reste en Europe', () => {
  assert.equal(resolveZone('Royaume-Uni', 'B1 1AA'), 'royaumeuni');
  assert.equal(resolveZone('United Kingdom', 'SW1A 1AA'), 'royaumeuni');
  assert.equal(resolveZone('GB', ''), 'royaumeuni');
  assert.equal(resolveZone('Royaume-Uni', 'BT1 5GS'), 'europe');
  assert.equal(resolveZone('Irlande', 'D02'), 'europe');
  assert.equal(resolveZone('France', '13340'), 'metropole');
});

test('prix Royaume-Uni : propre, sinon Europe, sinon métropole', () => {
  assert.equal(priceForZone({ zonePricesCents: { metropole: 1290, europe: 4900, royaumeuni: 5500 } }, 'royaumeuni'), 5500);
  assert.equal(priceForZone({ zonePricesCents: { metropole: 1290, europe: 4900 } }, 'royaumeuni'), 4900);
  assert.equal(priceForZone({ zonePricesCents: { metropole: 1290 } }, 'royaumeuni'), 1290);
});

test('interrupteur éteint : aucun changement, même vers la Grande-Bretagne', () => {
  avecEnv({ EXPORT_UK_ACTIF: null }, () => {
    const r = uk.regimeRoyaumeUni({ adresse: { country: 'Royaume-Uni', postalCode: 'B1 1AA' }, lignes: [boite(120000)], portCents: 6000 });
    assert.deepEqual(r, { export: false });
  });
});

test('export : TVA retirée des lignes au taux normal et du port, pas des lignes sous marge', () => {
  avecEnv({ EXPORT_UK_ACTIF: '1', UK_SEUIL_TVA_EUR: null }, () => {
    const r = uk.regimeRoyaumeUni({
      adresse: { country: 'Royaume-Uni', postalCode: 'B1 1AA' },
      lignes: [boite(120000), boite(30000, false)],
      portCents: 6000,
    });
    assert.equal(r.export, true);
    assert.equal(r.bloque, null);
    assert.equal(r.calcul.newTotalCents, 100000 + 30000 + 5000);
    assert.equal(r.calcul.vatAmountCents, 20000 + 1000);
    const vat = uk.vatCommande(r.calcul, 'GB');
    assert.equal(vat.export, true);
    assert.equal(vat.reverseCharge, false);
    assert.match(vat.legalMention, /262 I/);
  });
});

test('Irlande du Nord et UE : pas d\'export', () => {
  avecEnv({ EXPORT_UK_ACTIF: '1' }, () => {
    assert.equal(uk.regimeRoyaumeUni({ adresse: { country: 'Royaume-Uni', postalCode: 'BT7 1NN' }, lignes: [boite(120000)], portCents: 0 }).export, false);
    assert.equal(uk.regimeRoyaumeUni({ adresse: { country: 'Allemagne', postalCode: '10115' }, lignes: [boite(120000)], portCents: 0 }).export, false);
  });
});

test('£135 ou moins : refusé ; seuil réglable', () => {
  avecEnv({ EXPORT_UK_ACTIF: '1', UK_SEUIL_TVA_EUR: null }, () => {
    // 198 € TTC = 165 € HT : pile au seuil → refusé
    const r = uk.regimeRoyaumeUni({ adresse: { country: 'Royaume-Uni', postalCode: 'M1 1AE' }, lignes: [boite(19800)], portCents: 2400 });
    assert.equal(r.bloque, 'seuil');
    const ok = uk.regimeRoyaumeUni({ adresse: { country: 'Royaume-Uni', postalCode: 'M1 1AE' }, lignes: [boite(19900)], portCents: 2400 });
    assert.equal(ok.bloque, null);
  });
  avecEnv({ EXPORT_UK_ACTIF: '1', UK_SEUIL_TVA_EUR: '170,50' }, () => {
    assert.equal(uk.seuilCents(), 17050);
  });
});

test('caution encaissée vers la Grande-Bretagne : acceptée, ajoutée au total HT', () => {
  avecEnv({ EXPORT_UK_ACTIF: '1', UK_SEUIL_TVA_EUR: null }, () => {
    const r = uk.regimeRoyaumeUni({ adresse: { country: 'United Kingdom', postalCode: 'LS1 4AP' }, lignes: [boite(150000)], portCents: 6000, consigneCents: 30000 });
    assert.equal(r.bloque, null);
    // 1 250 € HT de pièce + 50 € HT de port + 300 € de consigne (hors TVA)
    assert.equal(r.calcul.newTotalCents, 125000 + 5000);
    assert.equal(r.totalCents, 125000 + 5000 + 30000);
  });
});

test('compta : une commande exportée est HT, TVA 0, régime « export »', () => {
  const order = { totalCents: 135000, vat: { export: true } };
  assert.equal(accounting.regimeDeCommande(order), 'export');
  const s = accounting.splitVatCommande(order);
  assert.equal(s.vatCents, 0);
  assert.equal(s.htCents, 135000);
});

test('venteHorsTaxe : autoliquidation et export', () => {
  assert.equal(uk.venteHorsTaxe({ vat: { export: true } }), true);
  assert.equal(uk.venteHorsTaxe({ vat: { reverseCharge: true } }), true);
  assert.equal(uk.venteHorsTaxe({ vat: {} }), false);
});

test('facture : export HT, mention 262 I, pas de n° de TVA', () => {
  const { computeTotals } = require('../../src/services/invoicePdf');
  const t = computeTotals({
    totalCents: 135000, shippingCostCents: 6000, itemsSubtotalCents: 150000,
    items: [{ unitPriceCents: 150000, quantity: 1 }],
    vat: { export: true, vatNumber: '', legalMention: uk.LEGAL_MENTION },
  });
  assert.equal(t.reverseCharge, true);
  assert.equal(t.exportHt, true);
  assert.equal(t.vatCents, 0);
  assert.equal(t.htCents, 135000);
  assert.equal(t.vatNumberEu, '');
  assert.match(t.vatLegalMention, /262 I/);
});

test('e-mail de confirmation : « Total HT » et TVA export pour une commande exportée', () => {
  const { buildOrderConfirmationEmail } = require('../../src/services/emailTemplates');
  const mail = buildOrderConfirmationEmail({
    order: { number: 'CPF-1', totalCents: 135000, shippingCostCents: 5000, itemsSubtotalCents: 130000, items: [{ name: 'Boîte DSG7', quantity: 1, unitPriceCents: 130000 }], vat: { export: true } },
    user: { firstName: 'Sam', email: 'x@example.com' },
    baseUrl: 'https://example.test',
  });
  const html = mail && (mail.html || '');
  assert.match(html, /TVA \(export, exonérée\)/);
  assert.doesNotMatch(html, /TVA \(20%\)/);
});
