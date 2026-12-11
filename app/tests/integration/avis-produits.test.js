/**
 * Avis produits saisis dans le back-office (/admin/avis-produits) → affichés
 * sur la fiche et balisés AggregateRating + Review (étoiles Google).
 *
 * Lancé par : npm test (mongodb-memory-server, jamais la production). Rendu
 * par l'application entière : la saisie admin, le contrôleur, le gabarit.
 */

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.BRAND = 'autoliva';
delete process.env.MONGODB_URI;
for (const cle of ['MAILERSEND_API_KEY', 'BREVO_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'MOLLIE_API_KEY',
  'MOLLIE_ORGANIZATION_TOKEN', 'SCALAPAY_API_KEY', 'PARCELWILL_API_KEY', 'TRACK17_API_KEY', 'MCP_BEARER_TOKEN',
  'BLOG_IMPORT_API_TOKEN', 'SAV_API_TOKEN', 'COMPTOIR_API_KEY', 'JUMINGO_API_KEY']) {
  process.env[cle] = '';
}
process.env.ADMIN_EMAIL = 'admin-avis-produits@example.com';
process.env.ADMIN_PASSWORD = 'mot-de-passe-de-test-avis-produits';
process.env.DE_AUTO_TRANSLATE = 'false';

const FIXTURE = require('../fixtures/fiches-produit-prod.json');
const DQ200 = FIXTURE.produits.find((p) => p.sku === '0AM 325 025');
const AUTRE = FIXTURE.produits.find((p) => p.sku.startsWith('DEK-'));

let serveur;
let http;
let base;
let cookie = '';

async function requete(chemin, { method = 'GET', form, sansSession = false } = {}) {
  const headers = {};
  if (!sansSession && cookie) headers.Cookie = cookie;
  let body;
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  const r = await fetch(base + chemin, { method, headers, body, redirect: 'manual' });
  return { status: r.status, location: r.headers.get('location') || '', html: await r.text() };
}

function produitLd(html) {
  const blocs = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  for (const b of blocs) {
    const d = JSON.parse(b[1]);
    const noeuds = Array.isArray(d['@graph']) ? d['@graph'] : [d];
    const p = noeuds.find((n) => n['@type'] === 'Product');
    if (p) return p;
  }
  return null;
}

function versMongo(p) {
  const doc = { ...p };
  delete doc._role;
  doc._id = new mongoose.Types.ObjectId(p._id);
  if (doc.localizations && doc.localizations.de) {
    doc.localizations = { de: { ...doc.localizations.de } };
    if (doc.localizations.de.translatedAt) doc.localizations.de.translatedAt = new Date(doc.localizations.de.translatedAt);
  }
  return doc;
}

test('avis produits : saisie admin → fiche + étoiles Google', async (t) => {
  serveur = await MongoMemoryServer.create();
  await mongoose.connect(serveur.getUri());
  t.after(async () => {
    if (http) await new Promise((r) => http.close(r));
    await mongoose.disconnect();
    await serveur.stop();
  });

  const db = mongoose.connection.db;
  await db.collection('products').insertMany([DQ200, AUTRE].map(versMongo));
  await db.collection('categories').insertMany([...new Set([DQ200.category, AUTRE.category])].map((name, i) => ({ name, slug: `cat-${i}`, isActive: true })));

  const Order = require('../../src/models/Order');
  const ProductReview = require('../../src/models/ProductReview');
  await new Order({
    userId: new mongoose.Types.ObjectId(),
    number: 'CPTEST-AVIS-1',
    items: [{ productId: new mongoose.Types.ObjectId(DQ200._id), name: DQ200.name, sku: DQ200.sku, unitPriceCents: 89000, quantity: 1, lineTotalCents: 89000 }],
    accountType: 'particulier', status: 'delivered',
    shippingAddress: { fullName: 'Julien Farge', line1: '1 rue du Test', postalCode: '06000', city: 'Nice' },
    billingAddress: { fullName: 'Julien Farge', line1: '1 rue du Test', postalCode: '06000', city: 'Nice' },
    subtotalCents: 89000, totalCents: 89000,
  }).save();

  const app = require('../../src/app');
  http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${http.address().port}`;

  const fiche = `/product/${encodeURIComponent(DQ200.slug)}/`;
  const ficheDe = `/de/produits/${encodeURIComponent(DQ200.localizations.de.slug)}-${DQ200._id}`;

  await t.test('connexion admin', async () => {
    const res = await fetch(`${base}/admin/connexion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD, returnTo: '/admin' }).toString(),
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);
  });

  await t.test('pages admin : réservées à l’admin, rendues sans erreur', async () => {
    const anonyme = await requete('/admin/avis-produits', { sansSession: true });
    assert.equal(anonyme.status, 302);
    const liste = await requete('/admin/avis-produits');
    assert.equal(liste.status, 200);
    assert.match(liste.html, /Aucun avis pour l'instant/);
    assert.match(liste.html, /href="\/admin\/avis-produits"/, 'lien dans le menu');
    const form = await requete(`/admin/avis-produits/nouveau?produit=${DQ200._id}`);
    assert.equal(form.status, 200);
    assert.ok(form.html.includes(`value="${DQ200._id}"`), 'produit présélectionné');
  });

  await t.test('sans avis : ni étoiles, ni section, ni balisage', async () => {
    const r = await requete(fiche, { sansSession: true });
    assert.equal(r.status, 200);
    const ld = produitLd(r.html);
    assert.ok(ld);
    assert.equal(ld.aggregateRating, undefined);
    assert.equal(ld.review, undefined);
    assert.ok(!r.html.includes('id="avis-clients"'));
    assert.ok(!r.html.includes('data-avis-resume'));
  });

  await t.test('saisie refusée : texte manquant, commande inconnue, commande sans ce produit', async () => {
    const base0 = { productId: DQ200._id, auteur: 'Julien F.', note: '5', date: '2026-11-20', publie: 'on' };
    const sansTexte = await requete('/admin/avis-produits', { method: 'POST', form: { ...base0, texte: '' } });
    assert.equal(sansTexte.status, 400);
    assert.match(sansTexte.html, /Collez le texte de l/);
    assert.match(sansTexte.html, /value="Julien F\."/, 'la saisie est conservée');

    const inconnue = await requete('/admin/avis-produits', { method: 'POST', form: { ...base0, texte: 'Top', commandeNumero: 'N-EXISTE-PAS' } });
    assert.equal(inconnue.status, 400);
    assert.match(inconnue.html, /introuvable/);

    const autreProduit = await requete('/admin/avis-produits', { method: 'POST', form: { ...base0, productId: AUTRE._id, texte: 'Top', commandeNumero: 'CPTEST-AVIS-1' } });
    assert.equal(autreProduit.status, 400);
    assert.match(autreProduit.html, /ne contient pas ce produit/);

    const futur = await requete('/admin/avis-produits', { method: 'POST', form: { ...base0, texte: 'Top', date: '2099-01-01' } });
    assert.equal(futur.status, 400);

    assert.equal(await ProductReview.countDocuments(), 0);
  });

  let idAvis4 = '';
  await t.test('deux avis saisis → fiche, étoiles et JSON-LD', async () => {
    const a = await requete('/admin/avis-produits', {
      method: 'POST',
      form: {
        productId: DQ200._id, auteur: 'Julien F.', ville: 'Nice', vehicule: 'Golf 7 1.4 TSI', note: '5',
        titre: 'Parfait', texte: 'Reçue en 48 h, montée sans souci.\n</script><b>gras</b>', date: '2026-11-20',
        commandeNumero: 'CPTEST-AVIS-1', publie: 'on',
      },
    });
    assert.equal(a.status, 302, a.html.slice(0, 300));
    assert.match(a.location, /\/admin\/avis-produits\?produit=/);

    const b = await requete('/admin/avis-produits', {
      method: 'POST',
      form: { productId: DQ200._id, auteur: 'Sophie M.', note: '4', texte: 'Bon produit, délai un peu long.', date: '2026-11-25', publie: 'on', suite: 'autre' },
    });
    assert.equal(b.status, 302);
    assert.match(b.location, /\/admin\/avis-produits\/nouveau\?produit=/, '« Ajouter et en saisir un autre »');
    idAvis4 = String((await ProductReview.findOne({ note: 4 }).lean())._id);

    const verifie = await ProductReview.findOne({ note: 5 }).lean();
    assert.equal(verifie.achatVerifie, true);
    assert.equal(verifie.creePar, process.env.ADMIN_EMAIL);

    const r = await requete(fiche, { sansSession: true });
    assert.equal(r.status, 200);
    const ld = produitLd(r.html);
    assert.deepEqual(ld.aggregateRating, { '@type': 'AggregateRating', ratingValue: '4.5', reviewCount: '2', bestRating: '5', worstRating: '1' });
    assert.equal(ld.review.length, 2);
    assert.equal(ld.review[0].author.name, 'Sophie M.', 'le plus récent d’abord');
    assert.equal(ld.review[0].datePublished, '2026-11-25');
    assert.equal(ld.review[1].reviewRating.ratingValue, '5');
    assert.ok(ld.review[1].reviewBody.includes('</script>'), 'texte intact dans le JSON-LD, échappé à la sérialisation');

    assert.ok(r.html.includes('id="avis-clients"'));
    assert.ok(r.html.includes('data-avis-resume'));
    assert.match(r.html, /Avis clients/);
    assert.match(r.html, /Achat vérifié/);
    assert.match(r.html, /Golf 7 1\.4 TSI/);
    assert.match(r.html, /20 novembre 2026/);
    assert.ok(r.html.includes('&lt;/script&gt;&lt;b&gt;gras&lt;/b&gt;'), 'texte client échappé dans la page');
    assert.ok(!r.html.includes('<b>gras</b>'));
    assert.equal((r.html.match(/<article data-avis /g) || []).length, 2);
  });

  await t.test('fiche allemande : même note, libellés traduits', async () => {
    const r = await requete(ficheDe, { sansSession: true });
    assert.equal(r.status, 200);
    assert.match(r.html, /Kundenbewertungen/);
    assert.match(r.html, /Verifizierter Kauf/);
    assert.equal(produitLd(r.html).aggregateRating.reviewCount, '2');
  });

  await t.test('masquer, modifier, supprimer', async () => {
    const masque = await requete(`/admin/avis-produits/${idAvis4}/publication`, { method: 'POST', form: { retour: 'produit' } });
    assert.equal(masque.status, 302);
    let ld = produitLd((await requete(fiche, { sansSession: true })).html);
    assert.equal(ld.aggregateRating.reviewCount, '1');
    assert.equal(ld.aggregateRating.ratingValue, '5');

    const edition = await requete(`/admin/avis-produits/${idAvis4}`);
    assert.equal(edition.status, 200);
    assert.match(edition.html, /Sophie M\./);

    const modif = await requete(`/admin/avis-produits/${idAvis4}`, {
      method: 'POST',
      form: { productId: DQ200._id, auteur: 'Sophie M.', note: '3', texte: 'Délai long.', date: '2026-11-25', publie: 'on' },
    });
    assert.equal(modif.status, 302);
    ld = produitLd((await requete(fiche, { sansSession: true })).html);
    assert.equal(ld.aggregateRating.ratingValue, '4');
    assert.equal(ld.aggregateRating.reviewCount, '2');

    const liste = await requete('/admin/avis-produits');
    assert.equal(liste.status, 200);
    assert.match(liste.html, /Délai long\./);
    assert.match(liste.html, /Achat vérifié/);

    for (const a of await ProductReview.find().lean()) {
      const s = await requete(`/admin/avis-produits/${a._id}/supprimer`, { method: 'POST', form: {} });
      assert.equal(s.status, 302);
    }
    const r = await requete(fiche, { sansSession: true });
    assert.equal(produitLd(r.html).aggregateRating, undefined);
    assert.ok(!r.html.includes('id="avis-clients"'));
  });
});
