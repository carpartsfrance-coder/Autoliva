/**
 * Suivi complet en ligne (SUIVI_COMPLET=testeurs) : un visiteur ordinaire ne
 * reçoit ni cookie, ni script, et rien n'est gardé de ce qu'il envoie ; un
 * navigateur testeur (lien secret ou bouton du back-office) est suivi.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.BRAND = 'autoliva';
process.env.DE_AUTO_TRANSLATE = 'false';
process.env.SUIVI_COMPLET = 'testeurs';
process.env.SESSION_SECRET = 'secret-de-test-suivi-testeurs';
process.env.ADMIN_EMAIL = 'admin-testeurs@example.com';
process.env.ADMIN_PASSWORD = 'mot-de-passe-de-test-testeurs';
delete process.env.MONGODB_URI;
for (const cle of ['MAILERSEND_API_KEY', 'BREVO_API_KEY', 'MOLLIE_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'PLATE_API_KEY', 'GTM_ID']) process.env[cle] = '';
const racine = path.join(__dirname, '..', '..');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
const cookieDe = (r, nom) => ((r.headers.getSetCookie().find((c) => c.startsWith(nom + '=')) || '').split(';')[0]);

test('mode testeurs : les vrais visiteurs ne sont jamais suivis', async (t) => {
  const serveur = await MongoMemoryServer.create();
  await mongoose.connect(serveur.getUri());
  const db = mongoose.connection.db;
  await db.collection('categories').insertMany([{ name: 'Tentes de toit', slug: 'tentes-de-toit', isActive: true }]);
  const app = require(path.join(racine, 'src', 'app'));
  const suivi = require(path.join(racine, 'src', 'services', 'suiviComplet'));
  const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    await new Promise((r) => http.close(r));
    await mongoose.disconnect();
    await serveur.stop();
  });
  const base = `http://127.0.0.1:${http.address().port}`;

  // Visiteur ordinaire : rien.
  const r1 = await fetch(`${base}/`, { headers: { Accept: 'text/html', 'User-Agent': UA } });
  assert.equal(cookieDe(r1, 'alt_vid'), '', 'pas de cookie de suivi');
  assert.equal(cookieDe(r1, 'alt_sid'), '');
  assert.doesNotMatch(await r1.text(), /suivi-complet\.js/, 'pas de script de suivi');
  const vid = 'v' + 'b'.repeat(24);
  const sid = 's' + 'b'.repeat(24);
  const corps = JSON.stringify({ v: 1, vid, sid, ev: [{ type: 'page_vue', t: Date.now(), chemin: '/' }] });
  const rc = await fetch(`${base}/api/suivi/collect`, { method: 'POST', body: corps, headers: { 'Content-Type': 'text/plain', 'User-Agent': UA } });
  assert.equal(rc.status, 204);
  await attendre(200);
  assert.equal(await db.collection('suivi_evenements').countDocuments({}), 0, 'rien gardé pour un visiteur ordinaire');
  assert.equal(await db.collection('suivi_visiteurs').countDocuments({}), 0);

  // Lien testeur : mauvaise clé refusée, bonne clé → cookie testeur.
  assert.equal((await fetch(`${base}/suivi/testeur/${'0'.repeat(32)}`, { redirect: 'manual' })).status, 404);
  const lien = await fetch(`${base}/suivi/testeur/${suivi.cleTesteur()}`, { redirect: 'manual' });
  assert.equal(lien.status, 302);
  const testeur = cookieDe(lien, 'alt_testeur');
  assert.equal(testeur, 'alt_testeur=1');

  // Testeur : cookies, script et collecte.
  const r2 = await fetch(`${base}/`, { headers: { Accept: 'text/html', 'User-Agent': UA, Cookie: testeur } });
  const vidT = cookieDe(r2, 'alt_vid').split('=')[1];
  const sidT = cookieDe(r2, 'alt_sid').split('=')[1];
  assert.match(vidT, /^v[0-9a-f]{24}$/);
  assert.match(await r2.text(), /suivi-complet\.js/);
  const corpsT = JSON.stringify({ v: 1, vid: vidT, sid: sidT, ev: [{ type: 'page_vue', t: Date.now(), chemin: '/', d: { titre: 'Accueil' } }] });
  await fetch(`${base}/api/suivi/collect`, { method: 'POST', body: corpsT, headers: { 'Content-Type': 'text/plain', 'User-Agent': UA, Cookie: `${testeur}; alt_vid=${vidT}; alt_sid=${sidT}` } });
  await attendre(300);
  const v = await db.collection('suivi_visiteurs').findOne({ _id: vidT });
  assert.ok(v, 'testeur suivi');
  assert.equal(v.nbPages, 1);

  // Arrêt : le cookie testeur est effacé.
  const arret = await fetch(`${base}/suivi/arreter`, { redirect: 'manual', headers: { Cookie: testeur } });
  assert.match(arret.headers.getSetCookie().join('\n'), /alt_testeur=; Path=\/; Max-Age=0/);

  // Back-office : lien à envoyer et bouton « Suivre ce navigateur ».
  const lg = await fetch(`${base}/admin/connexion`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD, returnTo: '/admin/suivi' }).toString(),
  });
  const admin = (lg.headers.get('set-cookie') || '').split(';')[0];
  const page = await (await fetch(`${base}/admin/suivi`, { headers: { Cookie: admin } })).text();
  assert.match(page, /seuls les navigateurs testeurs sont suivis/);
  assert.ok(page.includes(`/suivi/testeur/${suivi.cleTesteur()}`), 'lien testeur affiché');
  assert.match(page, /Suivre ce navigateur/);
  const bouton = await fetch(`${base}/admin/suivi/testeur`, { method: 'POST', redirect: 'manual', headers: { Cookie: admin, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(bouton.status, 302);
  assert.equal(cookieDe(bouton, 'alt_testeur'), 'alt_testeur=1');
});
