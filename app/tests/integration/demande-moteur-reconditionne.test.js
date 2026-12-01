/**
 * Une demande envoyée depuis /moteurs-reconditionnes, de bout en bout, sur la
 * VRAIE application : le lead garde « Moteur reconditionné », l'e-mail d'alerte
 * le dit dans son objet, la liste des leads l'affiche ainsi.
 *
 * 01/12/2026 : la campagne Google Ads « search_moteurs_reconditionnes » a
 * amené 3 demandes en un jour, affichées « Moteur occasion » partout ; on a
 * cru qu'elle n'en amenait aucune et elles ont été traitées comme des
 * demandes d'occasion.
 *
 * Lancé par : npm test (mongodb-memory-server, jamais la production). Aucun
 * envoi possible : clés vides, sendEmail remplacé, port éphémère, adresses
 * @example.com.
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
const IP = { 'CF-Connecting-IP': '198.51.100.77', 'User-Agent': UA };

function cookiesDe(reponse) {
  return (reponse.headers.getSetCookie() || []).map((c) => c.split(';')[0]).filter((c) => !/=$/.test(c)).join('; ');
}

async function attendreLead(AbandonedCart) {
  for (let i = 0; i < 100; i++) {
    const lead = await AbandonedCart.findOne({ captureSource: 'landing_moteurs' }).lean();
    if (lead) return lead;
    await new Promise((r) => setTimeout(r, 30));
  }
  return null;
}

test('demande de moteur reconditionné : étiquetée « Moteur reconditionné » de bout en bout', async (t) => {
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

  /* Arrivée par la pub, comme un vrai visiteur. */
  const page = await fetch(`${base}/moteurs-reconditionnes?utm_source=google&utm_medium=cpc&utm_campaign=search_moteurs_reconditionnes&gclid=TEST-GCLID-1`,
    { headers: { ...IP, Accept: 'text/html' } });
  const htmlPage = await page.text();
  assert.strictEqual(page.status, 200);
  assert.ok(htmlPage.includes('action="/moteurs-reconditionnes/devis"'), 'le formulaire envoie vers la bonne route');
  const cookie = cookiesDe(page);
  await new Promise((r) => setTimeout(r, 900)); // garde anti double envoi : 800 ms

  const corps = new URLSearchParams({ plate: 'AB-123-CD', phone: '06 12 34 56 78', email: 'client@example.com', fullName: 'Paul Martin', website: '' });
  const envoi = await fetch(`${base}/moteurs-reconditionnes/devis`, {
    method: 'POST',
    redirect: 'manual',
    headers: { ...IP, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', Referer: `${base}/moteurs-reconditionnes` },
    body: corps.toString(),
  });
  const htmlEnvoi = await envoi.text();
  assert.strictEqual(envoi.status, 200, htmlEnvoi.slice(0, 300));
  assert.ok(htmlEnvoi.includes('Votre demande est bien reçue'), 'message de succès affiché');

  const AbandonedCart = require('../../src/models/AbandonedCart');
  const lead = await attendreLead(AbandonedCart);
  assert.ok(lead, 'le lead est en base');
  assert.strictEqual(lead.requested.vehicle, 'Moteur reconditionné');

  /* E-mail d'alerte : plus de « [Moteur occasion] ». */
  const alerte = envoyes.find((m) => /AUT-\d{4}-\d{2}-/.test(m.subject) && m.toEmail !== 'client@example.com');
  assert.ok(alerte, 'e-mail d’alerte interne parti');
  assert.match(alerte.subject, /^\[Moteur reconditionné\] AUT-/);
  assert.match(alerte.html, /page \/moteurs-reconditionnes/);
  assert.ok(!/occasion/i.test(alerte.subject + alerte.text), 'l’alerte ne parle pas d’occasion');

  /* Liste des leads et connecteur. */
  const { toCardModel } = require('../../src/controllers/abandonedCartAdminController');
  const { resumeLead } = require('../../src/mcp/util/leads');
  assert.strictEqual(toCardModel(lead).captureBadge.label, 'Moteur reconditionné');
  const vu = resumeLead(lead, {});
  assert.strictEqual(vu.source, 'Moteur reconditionné');
  assert.strictEqual(vu.part, 'Moteur reconditionné');
});
