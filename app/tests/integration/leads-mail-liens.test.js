/**
 * Liens cliquables dans les mails envoyés aux leads (04/12/2026).
 *
 * Avant : le corps partait en texte simple. Une adresse https://autoliva.com/…
 * n'était pas cliquable, une balise <a> s'affichait telle quelle chez le
 * client. Maintenant :
 *   - [texte](https://…)  → le texte souligné et cliquable ;
 *   - https://… seule     → cliquable, le texte = l'adresse ;
 *   - tout le reste est échappé : <script> reste du texte, javascript: n'est
 *     jamais un lien ;
 *   - la version texte du mail affiche « texte (https://…) » ;
 *   - {lien_produit} et {lien_panier} sortent en liens ;
 *   - aucun suivi des clics (MailerSend réécrirait les liens).
 *
 * On appelle les VRAIS contrôleurs (aperçu ET envoi) contre un vrai MongoDB,
 * avec `fetch` remplacé : aucun e-mail ne peut partir.
 */

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.MAILERSEND_API_KEY = 'cle-de-test';
process.env.MAIL_FROM_EMAIL = 'contact@example.com';
process.env.MAIL_FORCE_TO = '';
process.env.MAIL_TEST_TO = '';
process.env.BREVO_API_KEY = '';
process.env.PUBLIC_BASE_URL = 'https://autoliva.com';

const AbandonedCart = require('../../src/models/AbandonedCart');
const Product = require('../../src/models/Product');
const ctrl = require('../../src/controllers/abandonedCartAdminController');
const { replaceArticleTokensPlain } = require('../../src/services/leadEmailTemplates');

const STYLE = 'style="color:#1a56db;text-decoration:underline;"';

function fausseReponse() {
  const res = { code: 200, payload: null };
  res.status = (c) => { res.code = c; return res; };
  res.json = (p) => { res.payload = p; return res; };
  return res;
}

function requete(id, body) {
  return {
    params: { id: String(id) },
    body,
    protocol: 'https',
    headers: { host: 'autoliva.com', accept: 'application/json' },
    get: () => '',
    session: { admin: { firstName: 'Lucas', lastName: '', email: 'lucas@example.com' } },
  };
}

const CORPS = [
  'Voici la pièce : [Boîte de transfert BMW ATC45L reconditionnée pour X3 X4 X5 X6](https://autoliva.com/product/boite-transfert-atc45l/) (1 390 €).',
  'Adresse seule : https://autoliva.com/product/boite-transfert-atc45l/?ref=a&b=2.',
  '<script>alert("x")</script>',
  '[Cliquez ici](javascript:alert(1)) et aussi javascript:alert(2)',
  'Votre fiche : {lien_produit}',
  'Votre panier : {lien_panier}',
  '<a href="https://autoliva.com/garantie/">la garantie</a>',
  'Ancien jeton : [[article|SKU-ATC45L|1390|Boîte ATC45L]]',
].join('\n');

test('liens cliquables dans les mails aux leads', async (t) => {
  const serveur = await MongoMemoryServer.create();
  await mongoose.connect(serveur.getUri());
  const vraiFetch = global.fetch;
  t.after(async () => {
    global.fetch = vraiFetch;
    await mongoose.disconnect();
    await serveur.stop();
  });

  await Product.collection.insertOne({ sku: 'SKU-ATC45L', slug: 'boite-transfert-atc45l', name: 'Boîte de transfert ATC45L', priceCents: 139000 });
  const lead = await AbandonedCart.create({
    sessionId: 'sess-liens',
    email: 'client@example.com',
    firstName: 'Paul',
    recoveryToken: 'jeton-recup',
    abandonedAt: new Date(),
    items: [{ productId: new mongoose.Types.ObjectId(), name: 'Boîte de transfert ATC45L', slug: 'boite-transfert-atc45l', price: 139000, quantity: 1 }],
    totalAmountCents: 139000,
  });

  let apercu;
  await t.test('aperçu : liens posés, le reste échappé', async () => {
    const res = fausseReponse();
    await ctrl.postLeadEmailPreview(requete(lead._id, { subject: 'Votre devis', body: CORPS }), res, (e) => { throw e; });
    assert.strictEqual(res.code, 200, JSON.stringify(res.payload));
    apercu = res.payload.previewHtml;

    assert.ok(apercu.includes(`<a href="https://autoliva.com/product/boite-transfert-atc45l/" ${STYLE}>Boîte de transfert BMW ATC45L reconditionnée pour X3 X4 X5 X6</a> (1 390 €).`), 'lien nommé + prix');
    assert.ok(apercu.includes(`<a href="https://autoliva.com/product/boite-transfert-atc45l/?ref=a&amp;b=2" ${STYLE}>https://autoliva.com/product/boite-transfert-atc45l/?ref=a&amp;b=2</a>.`), 'adresse seule, point final hors du lien');
    assert.ok(apercu.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'), '<script> affiché comme du texte');
    assert.ok(!/<script/i.test(apercu), 'aucune balise script');
    assert.ok(apercu.includes('[Cliquez ici](javascript:alert(1)) et aussi javascript:alert(2)'), 'javascript: reste du texte');
    assert.ok(!/href="javascript/i.test(apercu), 'aucun lien javascript:');
    /* Le panier ne garde pas le slug : {lien_produit} pointe sur /product/<id>, que le site résout. */
    assert.ok(apercu.includes(`Votre fiche : <a href="https://autoliva.com/product/${lead.items[0].productId}" ${STYLE}>`), '{lien_produit} cliquable');
    assert.ok(apercu.includes(`Votre panier : <a href="https://autoliva.com/panier/recuperer/jeton-recup" ${STYLE}>`), '{lien_panier} cliquable');
    assert.ok(apercu.includes(`<a href="https://autoliva.com/garantie/" ${STYLE}>la garantie</a>`), 'balise <a> collée → vrai lien');
    assert.ok(apercu.includes(`<a href="https://autoliva.com/product/boite-transfert-atc45l" ${STYLE}>Boîte ATC45L</a> (1390 €)`), 'ancien jeton [[article]] toujours rendu');
    assert.ok(apercu.includes('<br/>'), 'sauts de ligne gardés');
  });

  await t.test('envoi : même HTML que l’aperçu, version texte « texte (lien) », sans suivi des clics', async () => {
    const envois = [];
    global.fetch = async (url, options) => {
      envois.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 202, headers: { get: () => 'msg-test' }, text: async () => '', json: async () => ({}) };
    };
    const res = fausseReponse();
    await ctrl.postLeadSendEmail(requete(lead._id, { subject: 'Votre devis', body: CORPS }), res, (e) => { throw e; });
    assert.strictEqual(res.code, 200, JSON.stringify(res.payload));
    assert.strictEqual(envois.length, 1);
    const p = envois[0].body;

    assert.strictEqual(p.html, apercu, 'l’aperçu montre exactement ce qui part');
    assert.deepStrictEqual(p.settings, { track_clicks: false, track_opens: false });
    assert.ok(p.text.includes('Voici la pièce : Boîte de transfert BMW ATC45L reconditionnée pour X3 X4 X5 X6 (https://autoliva.com/product/boite-transfert-atc45l/) (1 390 €).'));
    assert.ok(p.text.includes('la garantie (https://autoliva.com/garantie/)'));
    assert.ok(p.text.includes('Boîte ATC45L (https://autoliva.com/product/boite-transfert-atc45l) (1390 €)'));
    assert.ok(p.text.includes('[Cliquez ici](javascript:alert(1))'), 'javascript: inchangé en texte');
  });

  await t.test('WhatsApp : lien en clair ; SMS : lien laissé au garde-fou', () => {
    const md = 'Voici [Boîte ATC45L](https://autoliva.com/product/x/) (1 390 €)';
    assert.strictEqual(replaceArticleTokensPlain(md, {}, 'https://autoliva.com'), 'Voici Boîte ATC45L (https://autoliva.com/product/x/) (1 390 €)');
    assert.strictEqual(replaceArticleTokensPlain(md, {}, 'https://autoliva.com', { includeUrl: false }), md);
  });
});
