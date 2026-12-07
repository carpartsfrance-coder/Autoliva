/**
 * Formulaire de contact : le robot « lien dans le nom » ne crée aucun lead.
 *
 * Lancé par : npm test  (MongoDB en mémoire, aucun envoi réel)
 *
 * Le 06/12/2026, un robot a déposé 72 faux contacts en 18 heures dans
 * « Leads à relancer » (« Sofia_plus started a chat: https://share.google/… »
 * en guise de nom). Le filtre (services/leadSpamFilter.js) l'écarte désormais.
 * Ce test passe par la vraie application : affichage du formulaire, envoi,
 * puis lecture de la base. Le témoin — un vrai client — prouve que le
 * formulaire enregistre toujours les demandes légitimes.
 */

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.BRAND = 'autoliva';
delete process.env.MONGODB_URI;
delete process.env.SITE_URL;
for (const cle of ['MAILERSEND_API_KEY', 'BREVO_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'MOLLIE_API_KEY',
  'MOLLIE_ORGANIZATION_TOKEN', 'SCALAPAY_API_KEY', 'PARCELWILL_API_KEY', 'TRACK17_API_KEY', 'MCP_BEARER_TOKEN',
  'BLOG_IMPORT_API_TOKEN', 'SAV_API_TOKEN', 'COMPTOIR_API_KEY', 'JUMINGO_API_KEY', 'RAPIDAPI_KEY']) {
  process.env[cle] = '';
}
process.env.DE_AUTO_TRANSLATE = 'false';
process.env.AUTO_DEVIS_ENABLED = 'false';

/* Les e-mails sont notés, jamais envoyés. */
const emailService = require('../../src/services/emailService');
const envoyes = [];
emailService.sendEmail = async (msg) => { envoyes.push(msg); return { ok: true }; };

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function cookiesDe(reponse) {
  return (reponse.headers.getSetCookie() || []).map((c) => c.split(';')[0]).filter((c) => !/=$/.test(c)).join('; ');
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('formulaire de contact : le robot au lien dans le nom ne crée aucun lead', async (t) => {
  const serveur = await MongoMemoryServer.create();
  await mongoose.connect(serveur.getUri());
  const app = require('../../src/app');
  const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${http.address().port}`;
  t.after(async () => {
    await new Promise((r) => http.close(r));
    await mongoose.disconnect();
    await serveur.stop();
  });
  const AbandonedCart = require('../../src/models/AbandonedCart');

  /* Un visiteur : il affiche le formulaire (cookie d'affichage posé), puis l'envoie. */
  async function envoyer(champs, ip) {
    const entetes = { 'User-Agent': UA, 'CF-Connecting-IP': ip };
    const page = await fetch(`${base}/contact`, { headers: entetes });
    assert.equal(page.status, 200);
    await pause(700); // garde anti-envoi instantané : 600 ms après l'affichage
    const r = await fetch(`${base}/contact`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...entetes, cookie: cookiesDe(page), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ mode: 'contact', subject: 'question', website: '', ...champs }).toString(),
    });
    return { status: r.status, html: await r.text() };
  }

  await t.test('le gabarit relevé en production : réponse normale, aucun lead, aucun e-mail', async () => {
    const appat = 'Sofia_plus started a chat: https://share.google/vyq6bucQpsayv2ACg';
    const r = await envoyer({
      firstName: appat, lastName: appat, email: 'robot@example.com', phone: '0612345678', message: appat,
    }, '198.51.100.10');
    /* Même réponse qu'un envoi réussi : un robot à qui l'on dit « rejeté »
       change de gabarit. */
    assert.equal(r.status, 200);
    await pause(400);
    assert.equal(await AbandonedCart.countDocuments({ email: 'robot@example.com' }), 0);
    assert.equal(envoyes.length, 0);
  });

  await t.test('témoin : un vrai client est bien enregistré', async () => {
    const r = await envoyer({
      firstName: 'Didier', lastName: 'Franck', email: 'didier.client@example.com', phone: '0784279293',
      vehicle: 'Audi A4 B8',
      message: 'Bonjour, la boîte de cette annonce irait-elle sur mon A4 2.0 TDI ? https://www.leboncoin.fr/ad/123456',
    }, '198.51.100.11');
    assert.equal(r.status, 200);
    let lead = null;
    for (let i = 0; i < 100 && !lead; i++) {
      lead = await AbandonedCart.findOne({ email: 'didier.client@example.com' }).lean();
      if (!lead) await pause(30);
    }
    assert.ok(lead, 'le lead du vrai client devrait exister');
    assert.equal(lead.captureSource, 'contact');
  });
});
