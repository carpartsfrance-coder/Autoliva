/**
 * Suivi complet : éteint par défaut (rien pour le site en ligne), et les
 * petites fonctions pures (navigateur, source, identité, masquage).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const racine = path.join(__dirname, '..', '..');
const suivi = require(path.join(racine, 'src/services/suiviComplet'));

test('éteint sans SUIVI_COMPLET=true : le middleware ne pose rien', () => {
  const avant = process.env.SUIVI_COMPLET;
  delete process.env.SUIVI_COMPLET;
  try {
    assert.equal(suivi.estActif(), false);
    let suite = false;
    const res = { locals: {}, setHeader: () => assert.fail('aucun cookie'), getHeader: () => undefined, on: () => assert.fail('rien noté') };
    suivi.middleware({ path: '/', method: 'GET', headers: { accept: 'text/html' } }, res, () => { suite = true; });
    assert.ok(suite);
    assert.equal(res.locals.suiviComplet, undefined);
  } finally {
    if (avant !== undefined) process.env.SUIVI_COMPLET = avant;
  }
});

test('le script n’est dans la page que si le serveur le demande', () => {
  const tete = fs.readFileSync(path.join(racine, 'src/views/partials/head.ejs'), 'utf8');
  assert.match(tete, /<% if \(typeof suiviComplet !== 'undefined' && suiviComplet\) \{ %><script src="\/js\/suivi-complet\.js/);
});

test('en ligne : jamais tous les visiteurs sans accord', () => {
  const render = fs.readFileSync(path.join(racine, '..', 'render.yaml'), 'utf8');
  assert.match(render, /- key: SUIVI_COMPLET\n\s+value: accord\n/, 'Render : mode accord');
  const avant = { s: process.env.SUIVI_COMPLET, n: process.env.NODE_ENV };
  try {
    process.env.NODE_ENV = 'production';
    process.env.SUIVI_COMPLET = 'true';
    assert.equal(suivi.mode(), 'testeurs', 'true en production = testeurs');
    assert.equal(suivi.estSuivi({ headers: {} }), false, 'visiteur ordinaire : pas suivi');
    assert.equal(suivi.estSuivi({ headers: { cookie: 'alt_testeur=1' } }), true);
    process.env.NODE_ENV = 'development';
    assert.equal(suivi.mode(), 'tous');
    process.env.SUIVI_COMPLET = '';
    assert.equal(suivi.mode(), '');
  } finally {
    if (avant.s === undefined) delete process.env.SUIVI_COMPLET; else process.env.SUIVI_COMPLET = avant.s;
    if (avant.n === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = avant.n;
  }
  const avant2 = process.env.SUIVI_COMPLET;
  try {
    process.env.SUIVI_COMPLET = 'accord';
    const accord = encodeURIComponent(JSON.stringify({ version: 1, analytics: true, ads: false }));
    const refus = encodeURIComponent(JSON.stringify({ version: 1, analytics: false, ads: true }));
    assert.equal(suivi.niveau({ headers: {} }), '', 'sans réponse au bandeau : rien');
    assert.equal(suivi.niveau({ headers: { cookie: `cpf_consent=${refus}` } }), '', 'mesure refusée : rien');
    assert.equal(suivi.niveau({ headers: { cookie: `cpf_consent=${accord}` } }), 'accord');
    assert.equal(suivi.niveau({ headers: { cookie: 'cpf_consent=pas-du-json' } }), '');
    assert.equal(suivi.niveau({ headers: { cookie: `alt_testeur=1; cpf_consent=${refus}` } }), 'complet', 'testeur : suivi complet');
  } finally {
    if (avant2 === undefined) delete process.env.SUIVI_COMPLET; else process.env.SUIVI_COMPLET = avant2;
  }
  assert.ok(suivi.cleValide(suivi.cleTesteur()));
  assert.ok(!suivi.cleValide('0'.repeat(32)));
  assert.ok(!suivi.cleValide(''));
});

test('navigateur, système et type d’appareil', () => {
  assert.deepEqual(suivi.analyserUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'), { navigateur: 'Safari', version: '17', os: 'iOS 17', type: 'mobile' });
  assert.equal(suivi.analyserUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0').navigateur, 'Edge');
  assert.equal(suivi.analyserUA('Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36').type, 'tablette');
});

test('source de la visite', () => {
  assert.equal(suivi.sourceDeLaPage({ referrer: 'https://www.google.fr/', parametres: {} }, 'localhost').canal, 'recherche Google / moteurs');
  assert.equal(suivi.sourceDeLaPage({ referrer: '', parametres: { gclid: 'x' } }, 'localhost').canal, 'publicité');
  assert.equal(suivi.libelleSource(suivi.sourceDeLaPage({ referrer: '', parametres: { utm_source: 'meta', utm_medium: 'paid' } })), 'meta / paid');
  assert.equal(suivi.sourceDeLaPage({ referrer: 'http://localhost:3000/produits', parametres: {} }, 'localhost').canal, 'interne');
});

test('identité tirée des champs, données sensibles masquées', () => {
  assert.deepEqual(suivi.identiteDepuisChamp('email', 'email', '', ' Jean@Ex.FR '), { email: 'jean@ex.fr' });
  assert.deepEqual(suivi.identiteDepuisChamp('tel', 'tel', '', '06 12 34 56 78'), { telephone: '06 12 34 56 78' });
  assert.deepEqual(suivi.identiteDepuisChamp('firstName', 'text', 'given-name', 'Jean'), { prenom: 'Jean' });
  assert.equal(suivi.identiteDepuisChamp('plate', 'text', '', 'AB-123-CD'), null);
  for (const n of ['password', 'mot_de_passe', 'cc-number', 'cvc', '_csrf', 'iban']) assert.ok(suivi.estSensible(n), n);
  for (const n of ['email', 'plate', 'ville', 'message']) assert.ok(!suivi.estSensible(n), n);
  assert.deepEqual(suivi.masquerCorps({ email: 'a@b.fr', password: 'x', qty: 2 }), { email: 'a@b.fr', password: '••••', qty: '2' });
});

test('politique de confidentialité : « 5 bis » avant « 6. Vos droits », en français et en allemand', () => {
  const { ajouter } = require(path.join(racine, 'src/migrations/autolivaSuiviAudience'));
  const fr = '5. Utilisation des cookies\nNotre site utilise des cookies.\n\n6. Vos droits concernant vos données personnelles\nVous avez le droit de…';
  const r = ajouter(fr, 'fr', 7);
  assert.ok(r.fait && r.ancre);
  assert.ok(r.texte.indexOf('5 bis. Mesure d’audience du site') > r.texte.indexOf('5. Utilisation des cookies'));
  assert.ok(r.texte.indexOf('5 bis.') < r.texte.indexOf('6. Vos droits'));
  assert.match(r.texte, /effacées 7 jours après votre dernière visite/);
  assert.match(r.texte, /texte que vous tapez dans les champs n’est jamais enregistré/);
  assert.match(r.texte, /\n\n6\. Vos droits/, 'le point 6 garde sa ligne vide');
  assert.doesNotMatch(r.texte, /<[a-z]/i, 'texte brut, sans balise');
  assert.equal(ajouter(r.texte, 'fr', 7).fait, false, 'un 2e passage ne change rien');

  const de = '5. Verwendung von Cookies\nUnsere Website verwendet Cookies.\n\n6. Ihre Rechte bezüglich Ihrer persönlichen Daten\n…';
  const r2 = ajouter(de, 'de', 7);
  assert.ok(r2.fait && r2.ancre);
  assert.ok(r2.texte.indexOf('5a. Reichweitenmessung der Website') < r2.texte.indexOf('6. Ihre Rechte'));
  assert.match(r2.texte, /7 Tage nach Ihrem letzten Besuch gelöscht/);

  const sansPoint6 = ajouter('Texte sans numéros.', 'fr', 7);
  assert.ok(sansPoint6.fait && !sansPoint6.ancre, 'ajouté à la fin si le point 6 manque');
  assert.equal(ajouter('', 'de', 7).fait, false, 'pas de version allemande : rien');
});

test('bandeau : « Gérer mes cookies » rouvre les choix, et chaque choix est annoncé à la page', () => {
  const pied = fs.readFileSync(path.join(racine, 'src/views/partials/footer.ejs'), 'utf8');
  // La CSP (script-src-attr 'none') bloque les onclick : le bouton ne faisait rien.
  assert.doesNotMatch(pied, /onclick="window\.cpfConsent/);
  assert.match(pied, /data-cpf-cookies/);
  assert.match(pied, /closest\('\[data-cpf-cookies\]'\)/);
  assert.match(pied, /consent\.banner\.bodySuivi/);
  assert.match(pied, /consent\.modal\.analytics\.descSuivi/);
  // Le suivi démarre dès l'accord et s'arrête s'il est retiré.
  assert.match(fs.readFileSync(path.join(racine, 'public/js/consent-banner.js'), 'utf8'), /new CustomEvent\('cpf:consent'/);
  for (const langue of ['fr', 'en', 'de']) {
    const dico = JSON.parse(fs.readFileSync(path.join(racine, `src/locales/${langue}.json`), 'utf8'));
    assert.match(dico['consent.banner.bodySuivi'], /%url%/, langue);
    assert.match(dico['consent.modal.analytics.descSuivi'], /%jours%/, langue);
  }
});

test('chronologie : un libellé lisible par type d’action', () => {
  assert.equal(suivi.decrireEvenement({ type: 'defilement', donnees: { pourcent: 75 } }).titre, "A descendu jusqu'à 75 % de la page");
  assert.equal(suivi.decrireEvenement({ type: 'datalayer', donnees: { evenement: 'add_to_cart', valeurs: { ecommerce: { value: 2499, items: [{ item_name: 'Escale', quantity: 1 }] } } } }).titre, 'Ajout au panier');
  assert.match(suivi.decrireEvenement({ type: 'champ', donnees: { label: 'E-mail', valeur: 'a@b.fr' } }).titre, /A rempli « E-mail »/);
  assert.equal(suivi.decrireEvenement({ type: 'clic', donnees: { texte: 'OK', rage: true } }).ton, 'rouge');
});
