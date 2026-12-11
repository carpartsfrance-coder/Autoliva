/**
 * Balise Google Ads d'Autoliva et politique de sécurité du contenu (CSP), 30/11/2026.
 *
 * Après « Tout accepter » dans le bandeau cookies, la balise Google Ads
 * appelle https://ad.doubleclick.net/ccm/s/collect : la CSP le bloquait
 * (connect-src), et une partie de la mesure des conversions était perdue
 * (Google Ads ≈ 30 % des visites). On vérifie ici, sur l'en-tête réellement
 * envoyé par le site, que chaque domaine demandé par Google pour Google Ads
 * est autorisé (developers.google.com/tag-platform/security/guides/csp,
 * section « Google Ads »), sans ouvrir plus large que nécessaire.
 * Même correction que sur ALTIVA (dépôt camptoit, PR #8).
 *
 * Aucune base, aucun envoi : clés vides, port éphémère.
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.BRAND = 'autoliva';
process.env.DE_AUTO_TRANSLATE = 'false';
delete process.env.MONGODB_URI;
delete process.env.SITE_URL;
for (const cle of ['MAILERSEND_API_KEY', 'BREVO_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'MOLLIE_API_KEY',
  'MOLLIE_ORGANIZATION_TOKEN', 'SCALAPAY_API_KEY', 'PARCELWILL_API_KEY', 'TRACK17_API_KEY', 'MCP_BEARER_TOKEN',
  'BLOG_IMPORT_API_TOKEN', 'SAV_API_TOKEN', 'COMPTOIR_API_KEY', 'JUMINGO_API_KEY']) {
  process.env[cle] = '';
}

/* Une source CSP autorise-t-elle cette origine ? « https://*.g.doubleclick.net »
   couvre « https://googleads.g.doubleclick.net », pas « https://ad.doubleclick.net ». */
function autorise(sources, origine) {
  const hote = new URL(origine).host;
  return sources.some((s) => {
    if (s === 'https:') return true;
    if (!s.startsWith('https://')) return false;
    const motif = s.slice('https://'.length);
    if (motif.startsWith('*.')) return hote.endsWith(motif.slice(1));
    return hote === motif;
  });
}

async function lireCsp(t) {
  const mongoose = require('mongoose');
  mongoose.set('bufferCommands', false);
  const app = require('../../src/app');
  const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((r) => http.close(r)));
  const r = await fetch(`http://127.0.0.1:${http.address().port}/js/consent-banner.js`);
  const entete = r.headers.get('content-security-policy');
  assert.ok(entete, 'en-tête Content-Security-Policy absent');
  const directives = {};
  for (const morceau of entete.split(';')) {
    const [nom, ...sources] = morceau.trim().split(/\s+/);
    if (nom) directives[nom] = sources;
  }
  return directives;
}

// Pays livrés (config/shippingZones.js) : Google choisit www.google.<pays>.
const PAYS = ['fr', 'be', 'de', 'es', 'it', 'pt', 'nl', 'lu', 'ch', 'at', 'ie'];

/* Section « Google Ads » de la doc Google (conversions, remarketing,
   liaison des conversions) + « Google Ads User Data ». */
const GOOGLE_ADS = {
  'script-src': ['https://www.googletagmanager.com', 'https://www.googleadservices.com', 'https://www.google.com'],
  'img-src': ['https://www.googletagmanager.com', 'https://www.googleadservices.com', 'https://googleads.g.doubleclick.net',
    'https://pagead2.googlesyndication.com', 'https://www.google.com', 'https://www.google.fr'],
  'connect-src': ['https://www.googletagmanager.com', 'https://www.googleadservices.com', 'https://googleads.g.doubleclick.net',
    'https://pagead2.googlesyndication.com', 'https://www.google.com', 'https://ad.doubleclick.net',
    ...PAYS.map((p) => `https://www.google.${p}`)],
  'frame-src': ['https://www.googletagmanager.com'],
};

test('CSP : la balise Google Ads n’est plus bloquée après l’accord', async (t) => {
  const csp = await lireCsp(t);
  for (const [directive, origines] of Object.entries(GOOGLE_ADS)) {
    assert.ok(csp[directive], `directive ${directive} absente`);
    for (const origine of origines) {
      assert.ok(autorise(csp[directive], origine), `${directive} doit autoriser ${origine}`);
    }
  }
  // Le domaine de l'erreur vue le 30/11/2026, nommé tel quel (pas via un joker).
  assert.ok(csp['connect-src'].includes('https://ad.doubleclick.net'));
  assert.ok(csp['connect-src'].includes('https://pagead2.googlesyndication.com'));

  // Pas plus large que nécessaire : ni joker global, ni tout doubleclick.net.
  for (const trop of ['*', 'https:', 'http:', 'https://*.doubleclick.net', 'https://*.google.com', 'https://*.googlesyndication.com']) {
    assert.ok(!csp['connect-src'].includes(trop), `connect-src ne doit pas contenir ${trop}`);
  }
});
