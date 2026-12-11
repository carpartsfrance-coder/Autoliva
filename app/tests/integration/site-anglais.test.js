/**
 * Site anglais (/en) servi de bout en bout, sans base de données.
 *
 * Les interrupteurs SITE_ANGLAIS et EN_INDEXABLE sont lus à chaque requête :
 * on les bascule entre deux appels, comme on le ferait dans Render.
 *
 * Aucune base, aucun envoi : clés vides, sessions en mémoire, port éphémère.
 */

const test = require('node:test');
const assert = require('node:assert');

process.env.BRAND = 'autoliva';
delete process.env.MONGODB_URI;
delete process.env.SITE_URL;
delete process.env.SITE_ANGLAIS;
delete process.env.EN_INDEXABLE;
for (const cle of ['MAILERSEND_API_KEY', 'BREVO_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'MOLLIE_API_KEY',
  'MOLLIE_ORGANIZATION_TOKEN', 'SCALAPAY_API_KEY', 'PARCELWILL_API_KEY', 'TRACK17_API_KEY', 'MCP_BEARER_TOKEN',
  'BLOG_IMPORT_API_TOKEN', 'SAV_API_TOKEN', 'COMPTOIR_API_KEY', 'ANTHROPIC_API_KEY']) {
  process.env[cle] = '';
}
process.env.DE_AUTO_TRANSLATE = 'false';

const mongoose = require('mongoose');

const robots = (html) => ((html.match(/<meta name="robots" content="([^"]*)"/) || [])[1] || '');
/* Les balises <link rel="alternate"> du <head> seulement : le sélecteur de
   langue porte aussi des hreflang, sur des <a>, qui ne déclarent rien à Google. */
const hreflangs = (html) => [...html.matchAll(/<link[^>]*hreflang="([^"]+)"/g)].map((m) => m[1]);

test('site anglais : éteint, allumé, puis ouvert à Google', async (t) => {
  mongoose.set('bufferCommands', false);
  const app = require('../../src/app');
  const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${http.address().port}`;
  t.after(() => {
    delete process.env.SITE_ANGLAIS;
    delete process.env.EN_INDEXABLE;
    return new Promise((r) => http.close(r));
  });
  const get = (chemin, headers = {}) => fetch(base + chemin, {
    redirect: 'manual',
    headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (test)', ...headers },
  });

  await t.test('éteint : /en redirige vers le français, aucun lien EN', async () => {
    const r = await get('/en/produits');
    assert.equal(r.status, 301);
    assert.ok(!/\/en(\/|$)/.test(r.headers.get('location') || ''), r.headers.get('location'));
    const fr = await (await get('/')).text();
    assert.ok(!hreflangs(fr).some((h) => h.startsWith('en')), hreflangs(fr).join(','));
    assert.ok(!/>EN<\/a>/.test(fr), 'le sélecteur ne propose pas EN');
  });

  await t.test('allumé : accueil anglais servi, mais noindex et hors hreflang', async () => {
    process.env.SITE_ANGLAIS = '1';
    const r = await get('/en');
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /<html[^>]*lang="en"/);
    assert.match(robots(html), /noindex/);
    assert.match(r.headers.get('x-robots-tag') || '', /noindex/);
    assert.ok(!hreflangs(html).some((h) => h.startsWith('en')), 'aucun hreflang anglais déclaré');
    assert.match(html, /og:locale" content="en_GB"/);
    const fr = await (await get('/')).text();
    assert.match(fr, />EN<\/a>/, 'le sélecteur propose EN');
  });

  /* Sans base, toutes les pages sont en noindex (français compris) : on ne
     peut vérifier ici que la déclaration hreflang. L'accueil est une page
     fixe, relue par construction : elle entre dans Google à l'ouverture. */
  await t.test('ouvert : l\'accueil anglais est déclaré à Google (hreflang en-GB)', async () => {
    process.env.SITE_ANGLAIS = '1';
    process.env.EN_INDEXABLE = '1';
    const html = await (await get('/en')).text();
    assert.ok(hreflangs(html).includes('en-GB'), hreflangs(html).join(','));
    const fr = await (await get('/')).text();
    assert.ok(hreflangs(fr).includes('en-GB'));
  });
});
