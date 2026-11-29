/**
 * Suivi des visiteurs (essais en local, SUIVI_COMPLET=true) :
 * cookies posés dès la 1re page, script chargé, collecte gzip, identité tirée
 * des champs, mots de passe masqués, valeurs « $… » gardées telles quelles,
 * pages du back-office et replay. Base en mémoire, vraie application.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const zlib = require('node:zlib');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.BRAND = 'autoliva';
process.env.DE_AUTO_TRANSLATE = 'false';
process.env.SUIVI_COMPLET = 'true';
process.env.ADMIN_EMAIL = 'admin-suivi@example.com';
process.env.ADMIN_PASSWORD = 'mot-de-passe-de-test-suivi';
delete process.env.MONGODB_URI;
for (const cle of ['MAILERSEND_API_KEY', 'BREVO_API_KEY', 'MOLLIE_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'PLATE_API_KEY', 'GTM_ID']) process.env[cle] = '';
const racine = path.join(__dirname, '..', '..');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

test('suivi complet : de la première page au replay dans le back-office', async (t) => {
  const serveur = await MongoMemoryServer.create();
  await mongoose.connect(serveur.getUri());
  const db = mongoose.connection.db;
  await db.collection('categories').insertMany([{ name: 'Tentes de toit', slug: 'tentes-de-toit', isActive: true }]);

  const app = require(path.join(racine, 'src', 'app'));
  const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    await new Promise((r) => http.close(r));
    await mongoose.disconnect();
    await serveur.stop();
  });
  const base = `http://127.0.0.1:${http.address().port}`;

  // 1re page : le serveur pose les deux cookies et la page charge le script.
  const r1 = await fetch(`${base}/?utm_source=newsletter&utm_campaign=hiver`, { headers: { Accept: 'text/html', 'User-Agent': UA } });
  const cookies = r1.headers.getSetCookie();
  const vid = (cookies.find((c) => c.startsWith('alt_vid=')) || '').split(';')[0].split('=')[1];
  const sid = (cookies.find((c) => c.startsWith('alt_sid=')) || '').split(';')[0].split('=')[1];
  assert.match(vid, /^v[0-9a-f]{24}$/);
  assert.match(sid, /^s[0-9a-f]{24}$/);
  assert.match(await r1.text(), /<script src="\/js\/suivi-complet\.js\?v=[^"]*" data-niveau="complet" async><\/script>/);

  const rr = await fetch(`${base}/suivi/rrweb.js`);
  assert.equal(rr.status, 200);
  assert.match(rr.headers.get('content-type'), /javascript/);

  // Collecte, comme le navigateur l'envoie (gzip).
  const maintenant = Date.now();
  const pid = 'p' + 'a'.repeat(24);
  const charge = {
    v: 1, vid, sid, pid, fp: 'abc123xyz',
    ap: { langue: 'fr-FR', fuseau: 'Europe/Paris', ecran: { l: 1440, h: 900, couleurs: 30 }, automatise: false, $where: 'sleep(1)' },
    ev: [
      { type: 'page_vue', t: maintenant, url: `${base}/`, chemin: '/?utm_source=newsletter', d: { titre: 'Accueil ALTIVA', referrer: '', parametres: { utm_source: 'newsletter', utm_campaign: 'hiver' } } },
      { type: 'clic', t: maintenant + 1000, chemin: '/', d: { texte: 'Voir la tente', balise: 'a', lien: `${base}/produits`, x: 10, y: 20 } },
      { type: 'champ', t: maintenant + 2000, chemin: '/', d: { nom: 'email', type: 'email', label: 'Votre e-mail', valeur: 'Camille@Exemple.fr' } },
      { type: 'champ', t: maintenant + 2500, chemin: '/', d: { nom: 'prenom', type: 'text', valeur: '$ips' } },
      { type: 'champ', t: maintenant + 3000, chemin: '/', d: { nom: 'password', type: 'password', valeur: 'secret123' } },
      { type: 'formulaire', t: maintenant + 3500, chemin: '/', d: { action: '/compte/connexion', methode: 'POST', champs: { email: 'camille@exemple.fr', mot_de_passe: 'secret123' } } },
      { type: 'datalayer', t: maintenant + 4000, chemin: '/', d: { evenement: 'purchase', valeurs: { event: 'purchase', ecommerce: { transaction_id: 'ALT-1001', value: 2499, items: [{ item_name: 'Escale' }] } } } },
      { type: 'page_quittee', t: maintenant + 5000, chemin: '/', d: { dureeMs: 5000, actifMs: 4200, defilementMax: 80 } },
    ],
    rr: [
      { type: 4, timestamp: maintenant, data: { href: `${base}/`, width: 1440, height: 900 } },
      { type: 2, timestamp: maintenant + 10, data: { node: { type: 0, childNodes: [], id: 1 }, initialOffset: { top: 0, left: 0 } } },
    ],
  };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(charge)));
  const rc = await fetch(`${base}/api/suivi/collect?z=1`, { method: 'POST', body: gz, headers: { 'Content-Type': 'application/octet-stream', 'User-Agent': UA, Cookie: `alt_vid=${vid}; alt_sid=${sid}` } });
  assert.equal(rc.status, 204);
  await attendre(300); // la requête de la 1re page est notée une fois la réponse partie

  const v = await db.collection('suivi_visiteurs').findOne({ _id: vid });
  assert.ok(v, 'visiteur enregistré');
  assert.equal(v.identite.email, 'camille@exemple.fr');
  assert.equal(v.identite.prenom, '$ips', 'une valeur « $… » est gardée telle quelle, pas lue comme un champ');
  assert.equal(v.nbSessions, 1);
  assert.equal(v.nbPages, 1);
  assert.equal(v.empreinte, 'abc123xyz');
  assert.equal(v.appareil.navigateur, 'Chrome');
  assert.equal(v.appareil.where, undefined);
  assert.equal(v.appareil['＄where'], 'sleep(1)', 'clé « $… » renommée, jamais exécutée');
  assert.equal(v.premiereSource.utmSource, 'newsletter');
  assert.equal(v.commandes[0].id, 'ALT-1001');
  assert.equal(v.commandes[0].valeurCents, 249900);
  assert.equal(v.estRobot, false);

  const s = await db.collection('suivi_sessions').findOne({ _id: sid });
  assert.equal(s.visiteur, vid);
  assert.equal(s.nbPages, 1);
  assert.equal(s.nbClics, 1);
  assert.equal(s.tempsActifMs, 4200);
  assert.equal(s.replayEvenements, 2);

  const mdp = await db.collection('suivi_evenements').findOne({ session: sid, type: 'champ', 'donnees.nom': 'password' });
  assert.equal(mdp.donnees.valeur, '••••', 'mot de passe jamais gardé');
  const form = await db.collection('suivi_evenements').findOne({ session: sid, type: 'formulaire' });
  assert.equal(form.donnees.champs.mot_de_passe, '••••');
  const requete = await db.collection('suivi_evenements').findOne({ visiteur: vid, type: 'requete' });
  assert.ok(requete, 'requête de la 1re page notée côté serveur');
  assert.equal(requete.donnees.statut, 200);

  // Corps illisible : refusé sans planter.
  const mauvais = await fetch(`${base}/api/suivi/collect?z=1`, { method: 'POST', body: 'pas du gzip', headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(mauvais.status, 400);

  // Back-office.
  const lg = await fetch(`${base}/admin/connexion`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD, returnTo: '/admin/suivi' }).toString(),
  });
  const admin = (lg.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(admin, 'connexion admin');
  const liste = await (await fetch(`${base}/admin/suivi`, { headers: { Cookie: admin } })).text();
  assert.match(liste, /Suivi des visiteurs/);
  assert.match(liste, /camille@exemple\.fr/);
  const fiche = await (await fetch(`${base}/admin/suivi/v/${vid}`, { headers: { Cookie: admin } })).text();
  assert.match(fiche, /Replay de la visite/);
  assert.match(fiche, /Clic sur « Voir la tente »/);
  assert.match(fiche, /Achat/);
  assert.doesNotMatch(fiche, /secret123/);
  const replay = await (await fetch(`${base}/admin/suivi/s/${sid}/replay`, { headers: { Cookie: admin } })).json();
  assert.equal(replay.length, 2);
  assert.equal(replay[1].type, 2);
  assert.equal((await fetch(`${base}/admin/suivi`, { redirect: 'manual' })).status, 302, 'sans connexion : renvoyé à la connexion');
});
