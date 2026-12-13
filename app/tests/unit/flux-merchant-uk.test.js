/**
 * Flux Google Merchant ROYAUME-UNI (/google-merchant-feed-en.xml).
 *
 * Ce que la vente vers la Grande-Bretagne change par rapport au flux allemand :
 * pays GB, zone de port « royaumeuni », prix HT quand l'export est actif (même
 * calcul que la page de paiement), seuil des 135 £, échanges standard écartés
 * tant que le retour de l'ancienne pièce n'est pas validé.
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

process.env.BRAND = 'autoliva';
delete process.env.SHOW_PRODUCT_DESCRIPTION;
delete process.env.SCALAPAY_ENABLED;
delete process.env.EXPORT_UK_ACTIF;
delete process.env.UK_SEUIL_TVA_EUR;
delete process.env.FLUX_UK_AVEC_CONSIGNE;

const flux = require('../../src/services/fluxMerchant');
const feedEn = require('../../src/routes/google-merchant-feed-en');
const { MOTIF } = flux;
const { verifierXmlBienForme } = require('../fixtures/xml-bien-forme');

const hex = () => crypto.randomBytes(12).toString('hex');

/** Pompe neuve traduite, sans consigne (cas réel de la production). */
function fiche(extra = {}) {
  const id = hex();
  return {
    _id: id,
    name: 'Pompe d’injection rotative Bosch 0460404972 neuve – Skoda Fabia I, Octavia I, Volkswagen Golf IV',
    slug: 'pompe-d-injection-rotative-bosch-0460404972-neuve',
    sku: 'PI-0460404972',
    category: 'Pompe à injection',
    brand: 'Bosch',
    priceCents: 114900,
    vatRecoverable: true,
    inStock: true,
    imageUrl: `/media/${hex()}`,
    galleryUrls: [],
    galleryTypes: [],
    badges: { condition: 'Neuf', cards: [] },
    consigne: { enabled: false, amountCents: 0, chargeUpfront: false },
    shippingDelayText: '24-72h',
    warranty: { months: 12, text: '' },
    compatibility: [{ make: 'Volkswagen', model: 'Golf IV', engine: '1.9 SDI' }],
    compatibleReferences: ['0460404972'],
    specs: [{ label: 'Type', value: 'Pompe rotative' }],
    shortDescription: 'Pompe d’injection rotative Bosch 0460404972 neuve.',
    description: '<p>Pompe d’injection rotative Bosch neuve.</p>',
    localizations: {
      en: {
        name: 'New Bosch Rotary Injection Pump 0460404972 – Skoda Fabia I, Octavia I, Volkswagen Golf IV',
        slug: 'new-bosch-rotary-injection-pump-0460404972',
        shortDescription: 'New Bosch VE rotary injection pump, reference 0460404972.',
        description: '<p>New Bosch VE rotary injection pump.</p>',
        translatedAt: new Date(),
      },
    },
    ...extra,
  };
}

const tarifsUk = (cents) => {
  const zones = [];
  return { zones, portDomicileCents: (p, zone) => { zones.push(zone); return cents; }, classeRetenue: () => null };
};

function avecEnv(vars, fn) {
  const avant = {};
  for (const k of Object.keys(vars)) { avant[k] = process.env[k]; if (vars[k] === null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally {
    for (const k of Object.keys(vars)) { if (avant[k] === undefined) delete process.env[k]; else process.env[k] = avant[k]; }
  }
}

test('flux UK : fiche traduite → article anglais, pays GB, zone royaumeuni', () => {
  const doc = fiche();
  const tarifs = tarifsUk(6360);
  const { items } = feedEn.construireArticles([doc], { tarifs });
  assert.equal(items.length, 1);
  const [it] = items;
  assert.deepEqual([...new Set(tarifs.zones)], ['royaumeuni']);
  assert.equal(it.title.startsWith('New Bosch Rotary Injection Pump 0460404972'), true);
  assert.equal(it.link, `https://autoliva.com/en/produits/new-bosch-rotary-injection-pump-0460404972-${doc._id}`);
  assert.equal(it.shipping.country, 'GB');
  assert.equal(it.shipping.service, 'Home delivery');
  assert.deepEqual([it.shipping.min_transit_time, it.shipping.max_transit_time], [3, 5]);
  assert.equal(it.condition, 'new');
  assert.ok(!/[àéèêç]|Pompe|neuve/.test(it.description), 'description anglaise : ' + it.description);
});

test('flux UK : fiche non traduite exclue', () => {
  const doc = fiche({ localizations: { de: { name: 'Einspritzpumpe', translatedAt: new Date() } } });
  assert.equal(feedEn.construireArticles([doc]).items.length, 0);
});

test('flux UK : export éteint → prix et port TTC, comme le panier', () => {
  avecEnv({ EXPORT_UK_ACTIF: null }, () => {
    const [it] = feedEn.construireArticles([fiche()], { tarifs: tarifsUk(6360) }).items;
    assert.equal(it.price, '1149.00 EUR');
    assert.equal(it.shipping.price, '63.60 EUR');
  });
});

test('flux UK : export actif → pièce et port HT, comme la page de paiement', () => {
  avecEnv({ EXPORT_UK_ACTIF: '1' }, () => {
    const [it] = feedEn.construireArticles([fiche()], { tarifs: tarifsUk(6360) }).items;
    assert.equal(it.price, '957.50 EUR'); // 1149 / 1,2
    assert.equal(it.shipping.price, '53.00 EUR'); // 63,60 / 1,2
    /* Pièce au régime de la marge (non récupérable) : prix inchangé, port HT. */
    const [marge] = feedEn.construireArticles([fiche({ vatRecoverable: false })], { tarifs: tarifsUk(6360) }).items;
    assert.equal(marge.price, '1149.00 EUR');
    assert.equal(marge.shipping.price, '53.00 EUR');
  });
});

test('flux UK : marchandise ≤ 135 £ exclue quand l’export est actif (refusée au paiement)', () => {
  avecEnv({ EXPORT_UK_ACTIF: '1', UK_SEUIL_TVA_EUR: null }, () => {
    const petite = fiche({ priceCents: 19800 }); // 165 € HT : au seuil, refusée
    const { items, bilan } = feedEn.construireArticles([petite]);
    assert.equal(items.length, 0);
    assert.equal(bilan.exclus[MOTIF.SOUS_SEUIL_UK], 1);
    assert.equal(feedEn.construireArticles([fiche({ priceCents: 19900 })]).items.length, 1);
  });
  avecEnv({ EXPORT_UK_ACTIF: null }, () => {
    assert.equal(feedEn.construireArticles([fiche({ priceCents: 19800 })]).items.length, 1, 'export éteint : pas de seuil');
  });
});

test('flux UK : échange standard écarté tant que FLUX_UK_AVEC_CONSIGNE n’est pas posé', () => {
  const echange = fiche({ consigne: { enabled: true, amountCents: 30000, chargeUpfront: false } });
  avecEnv({ FLUX_UK_AVEC_CONSIGNE: null }, () => {
    const { items, bilan } = feedEn.construireArticles([echange]);
    assert.equal(items.length, 0);
    assert.equal(bilan.exclus[MOTIF.CONSIGNE_UK], 1);
  });
  avecEnv({ FLUX_UK_AVEC_CONSIGNE: '1' }, () => {
    assert.equal(feedEn.construireArticles([echange]).items.length, 1);
  });
});

test('flux UK : XML bien formé, en-tête anglais', () => {
  const { items } = feedEn.construireArticles([fiche()]);
  const xml = feedEn.construireXml(items);
  verifierXmlBienForme(xml);
  assert.ok(xml.includes('United Kingdom'));
  assert.ok(xml.includes('<link>https://autoliva.com/en</link>'));
});

test('flux UK : 404 tant que le site anglais est éteint, 503 si la base est absente', async () => {
  const reponse = { statut: 200, entetes: {}, corps: null };
  const res = {
    removeHeader() {},
    set(h, v) { if (typeof h === 'string') reponse.entetes[h] = v; else Object.assign(reponse.entetes, h); return res; },
    status(s) { reponse.statut = s; return res; },
    send(c) { reponse.corps = c; return res; },
  };
  const avant = process.env.SITE_ANGLAIS;
  try {
    delete process.env.SITE_ANGLAIS;
    await feedEn({}, res);
    assert.equal(reponse.statut, 404);
    process.env.SITE_ANGLAIS = '1';
    feedEn._invalidateCache();
    await feedEn({}, res);
    assert.equal(reponse.statut, 503);
    assert.equal(reponse.entetes['Retry-After'], '120');
  } finally {
    if (avant === undefined) delete process.env.SITE_ANGLAIS; else process.env.SITE_ANGLAIS = avant;
  }
});
