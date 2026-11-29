/**
 * Suivi en ligne avec accord (SUIVI_COMPLET=accord, 30/11/2026) : sans
 * accord « Mesure d'audience », ni cookie ni ligne en base ; avec l'accord,
 * le visiteur est suivi mais le serveur ne garde ni texte tapé, ni texte
 * collé, ni empreinte ; le bandeau et la politique de confidentialité le
 * disent ; les testeurs restent en suivi complet.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.BRAND = 'autoliva';
process.env.DE_AUTO_TRANSLATE = 'false';
process.env.SUIVI_COMPLET = 'accord';
process.env.SUIVI_RETENTION_JOURS = '7';
process.env.SESSION_SECRET = 'secret-de-test-suivi-accord';
delete process.env.MONGODB_URI;
for (const cle of ['MAILERSEND_API_KEY', 'BREVO_API_KEY', 'MOLLIE_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'PLATE_API_KEY', 'GTM_ID']) process.env[cle] = '';
const racine = path.join(__dirname, '..', '..');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
const cookieDe = (r, nom) => ((r.headers.getSetCookie().find((c) => c.startsWith(nom + '=')) || '').split(';')[0]);
const ACCORD = 'cpf_consent=' + encodeURIComponent(JSON.stringify({ version: 1, analytics: true, ads: false }));
const REFUS = 'cpf_consent=' + encodeURIComponent(JSON.stringify({ version: 1, analytics: false, ads: false }));

test('mode accord : seuls les visiteurs qui acceptent sont suivis, sans ce qu’ils tapent', async (t) => {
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

  // Pas encore de réponse au bandeau (ou refus) : script en attente, aucun cookie, rien en base.
  for (const cookie of ['', REFUS]) {
    const r = await fetch(`${base}/`, { headers: { Accept: 'text/html', 'User-Agent': UA, Cookie: cookie } });
    assert.equal(cookieDe(r, 'alt_vid'), '', 'pas de cookie de suivi');
    const html = await r.text();
    assert.match(html, /suivi-complet\.js\?v=[^"]*" data-niveau="attente"/);
    assert.match(html, /jamais le texte que vous tapez/, 'le bandeau décrit la mesure');
    assert.match(html, /Données gardées 7 jours/);
  }
  const vid0 = 'v' + 'c'.repeat(24);
  const sid0 = 's' + 'c'.repeat(24);
  await fetch(`${base}/api/suivi/collect`, { method: 'POST', body: JSON.stringify({ vid: vid0, sid: sid0, ev: [{ type: 'page_vue', t: Date.now(), chemin: '/' }] }), headers: { 'Content-Type': 'text/plain', Cookie: REFUS } });
  await attendre(200);
  assert.equal(await db.collection('suivi_evenements').countDocuments({}), 0, 'rien gardé sans accord');

  // Accord donné.
  const r1 = await fetch(`${base}/`, { headers: { Accept: 'text/html', 'User-Agent': UA, Cookie: ACCORD } });
  assert.match(await r1.text(), /data-niveau="accord"/);
  const vid = cookieDe(r1, 'alt_vid').split('=')[1];
  const sid = cookieDe(r1, 'alt_sid').split('=')[1];
  assert.match(vid, /^v[0-9a-f]{24}$/);
  assert.match(r1.headers.getSetCookie().find((c) => c.startsWith('alt_vid=')), /Max-Age=34128000/, '13 mois au plus');
  const maintenant = Date.now();
  const corps = {
    vid, sid, fp: 'empreinte123',
    ev: [
      { type: 'page_vue', t: maintenant, chemin: '/', d: { titre: 'Accueil', parametres: {} } },
      // Un navigateur modifié qui enverrait quand même ce qui est tapé :
      { type: 'champ', t: maintenant + 1, chemin: '/commande/livraison', d: { nom: 'email', type: 'email', label: 'E-mail', valeur: 'camille@exemple.fr' } },
      { type: 'formulaire', t: maintenant + 2, chemin: '/commande/livraison', d: { action: '/commande/livraison', champs: { email: 'camille@exemple.fr', ville: '' } } },
      { type: 'colle', t: maintenant + 3, chemin: '/', d: { champ: 'adresse', texte: '12 rue de la Paix' } },
      { type: 'clic', t: maintenant + 4, chemin: '/', d: { balise: 'input', texte: 'camille@exemple.fr' } },
    ],
  };
  await fetch(`${base}/api/suivi/collect`, { method: 'POST', body: JSON.stringify(corps), headers: { 'Content-Type': 'text/plain', 'User-Agent': UA, Cookie: `${ACCORD}; alt_vid=${vid}; alt_sid=${sid}` } });
  await attendre(300);
  const v = await db.collection('suivi_visiteurs').findOne({ _id: vid });
  assert.ok(v, 'visiteur suivi avec son accord');
  assert.equal(v.niveau, 'accord');
  assert.equal(v.empreinte || '', '', 'pas d’empreinte');
  assert.ok(!v.identite || !v.identite.email, 'pas d’identité tirée de ce qu’il tape');
  const tout = JSON.stringify(await db.collection('suivi_evenements').find({ visiteur: vid }).toArray());
  assert.doesNotMatch(tout, /camille@exemple\.fr|12 rue de la Paix/, 'rien de ce qui est tapé ou collé');
  const champ = await db.collection('suivi_evenements').findOne({ visiteur: vid, type: 'champ' });
  assert.equal(champ.donnees.rempli, true);
  const form = await db.collection('suivi_evenements').findOne({ visiteur: vid, type: 'formulaire' });
  assert.deepEqual(form.donnees.champs, { email: '(rempli)', ville: '' });

  // Testeur : suivi complet, même sans accord.
  const lien = await fetch(`${base}/suivi/testeur/${suivi.cleTesteur()}`, { redirect: 'manual' });
  const testeur = cookieDe(lien, 'alt_testeur');
  const r2 = await fetch(`${base}/`, { headers: { Accept: 'text/html', 'User-Agent': UA, Cookie: `${testeur}; ${REFUS}` } });
  assert.match(await r2.text(), /data-niveau="complet"/);

  // Politique de confidentialité complétée au démarrage (français et allemand).
  await db.collection('legalpages').insertOne({
    slug: 'confidentialite', title: 'Politique de confidentialité',
    content: '5. Utilisation des cookies\nNotre site utilise des cookies.\n\n6. Vos droits concernant vos données personnelles\n…',
    localizations: { de: { content: '5. Verwendung von Cookies\n…\n\n6. Ihre Rechte bezüglich Ihrer persönlichen Daten\n…', translatedAt: new Date() } },
  });
  const { autolivaSuiviAudience } = require(path.join(racine, 'src', 'migrations', 'autolivaSuiviAudience'));
  await autolivaSuiviAudience(mongoose.connection);
  const politique = await db.collection('legalpages').findOne({ slug: 'confidentialite' });
  assert.match(politique.content, /5 bis\. Mesure d’audience du site/);
  assert.match(politique.content, /effacées 7 jours après votre dernière visite/);
  assert.match(politique.localizations.de.content, /5a\. Reichweitenmessung der Website/);
  await autolivaSuiviAudience(mongoose.connection);
  assert.equal((await db.collection('legalpages').findOne({ slug: 'confidentialite' })).content.split('5 bis.').length, 2, 'une seule fois');
  const page = await (await fetch(`${base}/legal/confidentialite`, { headers: { Accept: 'text/html' } })).text();
  assert.match(page, /5 bis\. Mesure d’audience du site/, 'visible sur la page publique');
});
