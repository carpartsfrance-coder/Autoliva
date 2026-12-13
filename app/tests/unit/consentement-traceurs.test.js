/**
 * Traceurs soumis au bandeau cookies (13/12/2026).
 *
 *  — provenance des visites (gclid, utm, site d'origine) : seulement avec
 *    l'accord « Publicité » ; enregistrée au moment de l'accord par
 *    /api/consentement/provenance, effacée au retrait ;
 *  — statistiques internes : anonymes sans l'accord « Mesure d'audience ».
 */

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

const AttributionTouch = require('../../src/models/AttributionTouch');
const AnalyticsEvent = require('../../src/models/AnalyticsEvent');
const consentement = require('../../src/services/consentement');
const captureAttribution = require('../../src/middlewares/captureAttribution');
const analyticsController = require('../../src/controllers/analyticsController');
const eventTracker = require('../../src/services/eventTracker');

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const choix = (analytics, ads) => 'cpf_consent=' + encodeURIComponent(JSON.stringify({ version: 1, analytics, ads, timestamp: '2026-12-13T10:00:00.000Z' }));

const ecrits = [];
AttributionTouch.create = async (doc) => { ecrits.push(doc); return doc; };
AttributionTouch.updateOne = (filtre, maj) => { ecrits.push({ ...maj.$setOnInsert }); return Promise.resolve({}); };

function req({ path = '/produits', query = {}, referer = '', cookie = '', session = {}, method = 'GET', body = null, accept = 'text/html' } = {}) {
  const qs = new URLSearchParams(query).toString();
  return {
    method, path, originalUrl: path + (qs ? '?' + qs : ''), query, body,
    hostname: 'autoliva.com', ip: '203.0.113.9',
    headers: { accept, referer, 'user-agent': CHROME, cookie },
    session, sessionID: 'sid-serveur',
  };
}
function res() {
  const r = { cookies: [], statut: 200 };
  r.append = (n, v) => { if (n === 'Set-Cookie') r.cookies.push(v); };
  r.status = (s) => { r.statut = s; return r; };
  r.end = () => r;
  return r;
}
const pose = (r, nom) => r.cookies.some((c) => c.startsWith(nom + '=') && !/Max-Age=0/.test(c));
const efface = (r, nom) => r.cookies.some((c) => c.startsWith(nom + '=;') && /Max-Age=0/.test(c));

test('lecture du choix : rien sans cookie, version ou JSON invalides', () => {
  assert.deepEqual(consentement.lire(req()), { audience: false, publicite: false });
  assert.deepEqual(consentement.lire(req({ cookie: choix(true, false) })), { audience: true, publicite: false });
  assert.deepEqual(consentement.lire(req({ cookie: 'cpf_consent=%7Bpas-du-json' })), { audience: false, publicite: false });
  const v2 = 'cpf_consent=' + encodeURIComponent(JSON.stringify({ version: 2, analytics: true, ads: true }));
  assert.deepEqual(consentement.lire(req({ cookie: v2 })), { audience: false, publicite: false });
});

test('clic Google Ads SANS accord publicité : ni cookie, ni session, ni base', async () => {
  ecrits.length = 0;
  for (const cookie of ['', choix(true, false)]) {
    const rq = req({ query: { gclid: 'G-123', utm_source: 'google' }, cookie });
    const rs = res();
    await captureAttribution(rq, rs, () => {});
    assert.equal(rs.cookies.length, 0, 'aucun cookie');
    assert.equal(rq.session.attribution, undefined, 'rien en session');
  }
  assert.equal(ecrits.length, 0, 'rien en base');
});

test('clic Google Ads AVEC accord publicité : capté comme avant', async () => {
  ecrits.length = 0;
  const rq = req({ query: { gclid: 'G-456' }, cookie: choix(false, true) });
  const rs = res();
  await captureAttribution(rq, rs, () => {});
  assert.ok(pose(rs, 'cpf_attr') && pose(rs, 'cpf_attr_first'));
  assert.equal(rq.session.attribution.lastTouch.gclid, 'G-456');
  assert.equal(ecrits.length, 1);
});

test('cookies de provenance d\'avant (sans accord) : effacés à la page suivante', async () => {
  const ancien = 'cpf_attr=' + encodeURIComponent(JSON.stringify({ gclid: 'vieux' }));
  const rs = res();
  await captureAttribution(req({ cookie: `${ancien}; cpf_attr_first=x; ${choix(false, false)}` }), rs, () => {});
  assert.ok(efface(rs, 'cpf_attr') && efface(rs, 'cpf_attr_first'));
  assert.ok(!rs.cookies.some((c) => c.startsWith('cpf_arr=')), 'rien d\'autre');
});

test('commande sans accord publicité : aucune attribution, même avec une session d\'avant', () => {
  const session = { attribution: { lastTouch: { gclid: 'G-789' } } };
  assert.equal(captureAttribution.buildOrderAttribution(req({ session })), undefined);
  assert.equal(captureAttribution.buildOrderAttribution(req({ session, cookie: choix(false, true) })).lastTouch.gclid, 'G-789');
});

test('accord donné sur la page d\'arrivée : la provenance est enregistrée à ce moment', async () => {
  ecrits.length = 0;
  const post = (body, cookie = choix(false, true), session = {}) => {
    const rq = req({ method: 'POST', path: '/api/consentement/provenance', accept: '*/*', cookie, session, body });
    const rs = res();
    captureAttribution.postProvenance(rq, rs);
    assert.equal(rs.statut, 204);
    return { rq, rs };
  };

  // Clic pub : gclid lu dans l'adresse de la page où le visiteur a choisi.
  const pub = post({ action: 'accord', landing: '/produits/dq200?gclid=G-AAA&utm_source=google', referrer: 'https://www.google.com/', lang: 'fr' });
  assert.equal(pub.rq.session.attribution.lastTouch.gclid, 'G-AAA');
  assert.equal(pub.rq.session.attribution.lastTouch.landingPath, '/produits/dq200?gclid=G-AAA&utm_source=google');
  assert.ok(pose(pub.rs, 'cpf_attr'));

  // Google gratuit : arrivée enregistrée avec son référent.
  const gratuit = post({ action: 'accord', landing: '/', referrer: 'https://www.google.fr/' });
  assert.equal(gratuit.rq.session.attribution.visitTouch.referrer, 'https://www.google.fr/');

  // Choix fait sur une page suivante (référent interne) : rien.
  const interne = post({ action: 'accord', landing: '/panier', referrer: 'https://autoliva.com/produits' });
  assert.equal(interne.rq.session.attribution, undefined);

  // Adresse d'un autre site : refusée.
  const ailleurs = post({ action: 'accord', landing: 'https://evil.example/?gclid=X' });
  assert.equal(ailleurs.rq.session.attribution, undefined);

  // Sans le cookie d'accord : rien, quoi que dise le corps.
  const sansAccord = post({ action: 'accord', landing: '/?gclid=G-ZZZ' }, choix(true, false));
  assert.equal(sansAccord.rq.session.attribution, undefined);

  assert.equal(ecrits.length, 2, 'deux arrivées en base : la pub et Google gratuit');
});

test('accord retiré : provenance effacée (session et cookies)', () => {
  const session = { attribution: { lastTouch: { gclid: 'G-1' } } };
  const rq = req({ method: 'POST', session, body: { action: 'retrait' }, cookie: choix(false, false) });
  const rs = res();
  captureAttribution.postProvenance(rq, rs);
  assert.equal(rq.session.attribution, undefined);
  assert.ok(efface(rs, 'cpf_attr') && efface(rs, 'cpf_attr_first') && efface(rs, 'cpf_arr'));
});

test('statistiques internes : anonymes sans accord « Mesure d\'audience »', async (t) => {
  const inseres = [];
  const origInsert = AnalyticsEvent.insertMany;
  const origCreate = AnalyticsEvent.create;
  AnalyticsEvent.insertMany = async (docs) => { inseres.push(...docs); return docs; };
  AnalyticsEvent.create = (doc) => { inseres.push(doc); return Promise.resolve(doc); };
  const etat = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), 'readyState');
  Object.defineProperty(mongoose.connection, 'readyState', { get: () => 1, configurable: true });
  t.after(() => {
    AnalyticsEvent.insertMany = origInsert;
    AnalyticsEvent.create = origCreate;
    delete mongoose.connection.readyState;
    if (etat) Object.defineProperty(Object.getPrototypeOf(mongoose.connection), 'readyState', etat);
  });

  const session = {
    user: { _id: new mongoose.Types.ObjectId(), email: 'client@example.com' },
    emailHash: 'hash-client',
    attribution: { lastTouch: { gclid: 'G-STAT', utmSource: 'google', utmMedium: 'cpc' } },
  };
  const beacon = (cookie) => req({
    method: 'POST', path: '/api/analytics/track', accept: '*/*', cookie, session,
    body: { events: [{ type: 'pageview', page: '/', sessionId: 'Songlet123' }] },
  });

  await analyticsController.postTrackEvent(beacon(choix(false, true)), res());
  const [anonyme] = inseres.splice(0);
  assert.equal(anonyme.sessionId, 'Songlet123', 'identifiant d\'onglet, pas la session');
  assert.equal(anonyme.userId, null);
  assert.equal(anonyme.emailHash, '');
  assert.equal(anonyme.gclid, '');
  assert.equal(anonyme.source, 'google', 'la source de la visite reste comptée');

  await analyticsController.postTrackEvent(beacon(choix(true, true)), res());
  const [lie] = inseres.splice(0);
  assert.equal(lie.sessionId, 'sid-serveur');
  assert.equal(String(lie.userId), String(session.user._id));
  assert.equal(lie.emailHash, 'hash-client');
  assert.equal(lie.gclid, 'G-STAT');

  eventTracker.track(req({ session, cookie: '' }), 'add_to_cart', { productName: 'DQ200' });
  const [serveurAnonyme] = inseres.splice(0);
  assert.equal(serveurAnonyme.sessionId, '');
  assert.equal(serveurAnonyme.userId, null);
  assert.equal(serveurAnonyme.emailHash, '');
  assert.equal(serveurAnonyme.ipHash, '');
  assert.equal(serveurAnonyme.gclid, '');

  eventTracker.track(req({ session, cookie: choix(true, false) }), 'add_to_cart', { productName: 'DQ200' });
  const [serveurLie] = inseres.splice(0);
  assert.equal(serveurLie.sessionId, 'sid-serveur');
  assert.equal(serveurLie.emailHash, 'hash-client');
  assert.ok(serveurLie.ipHash);
});
