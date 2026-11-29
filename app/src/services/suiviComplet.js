'use strict';

/* Suivi des visiteurs (back-office → « Suivi des visiteurs », /admin/suivi).
 * Repris du site ALTIVA (dépôt camptoit) le 30/11/2026.
 *
 * Ce que fait chaque visiteur suivi, rattaché à un identifiant durable :
 * pages vues, clics, défilement, champs remplis, formulaires envoyés,
 * copier-coller, erreurs, événements du dataLayer (fiche vue, panier, achat),
 * requêtes reçues par le serveur, appareil, adresse IP, et un enregistrement
 * rrweb qui se rejoue comme une vidéo.
 *
 * Sans SUIVI_COMPLET : aucun cookie, aucun script, aucune route.
 *   - SUIVI_COMPLET=true hors production : tous les visiteurs (essais).
 *   - En ligne (SUIVI_COMPLET=accord, render.yaml) : les navigateurs testeurs
 *     (bouton du back-office ou lien secret) en suivi complet, et les visiteurs
 *     qui acceptent « Mesure d'audience » dans le bandeau cookies, sans le
 *     texte tapé ni empreinte. Un visiteur qui n'a pas accepté n'est jamais
 *     suivi.
 *
 * Mots de passe et numéros de carte jamais gardés. Volume plafonné
 * (SUIVI_PLAFOND_MO) : le site a 1 000 à 1 500 visites par jour.
 */

const crypto = require('crypto');
const zlib = require('zlib');
const mongoose = require('mongoose');
const { estRobot } = require('./robots');
const { ipDuVisiteur } = require('./robotsVerifies');
const { classifyReferrer, refererHost } = require('./sourceVisite');

const COOKIE_VISITEUR = 'alt_vid';
const COOKIE_SESSION = 'alt_sid';
// 13 mois au plus pour un cookie de mesure d'audience (recommandation CNIL).
const DUREE_VISITEUR_S = 395 * 24 * 3600;
const DUREE_SESSION_S = 30 * 60;
const ID_RE = /^[vsp][0-9a-f]{24}$/;

const MAX_EVENEMENTS = 500;
const MAX_REPLAY = 20000;
const MAX_DONNEES = 20000; // caractères JSON par événement

const COOKIE_TESTEUR = 'alt_testeur';
const DUREE_TESTEUR_S = 90 * 24 * 3600;

/* Trois modes (SUIVI_COMPLET) :
   - « tous » (true, hors production seulement, `npm run local`) : chaque
     visiteur est suivi, sans lui demander son accord.
   - « testeurs » : seuls les navigateurs qui ont activé le suivi eux-mêmes
     (bouton du back-office ou lien secret, cookie alt_testeur). true en
     production revient à ce mode.
   - « accord » (en ligne, décision du 30/11/2026) : les testeurs, plus chaque
     visiteur qui accepte « Mesure d'audience » dans le bandeau cookies. Pour
     ces visiteurs, le texte tapé n'est jamais gardé et il n'y a pas
     d'empreinte de l'appareil. Sans accord : ni cookie de suivi, ni envoi,
     ni ligne en base (le script est dans la page mais attend l'accord).

   Niveau d'un navigateur : « complet » (tous / testeur), « accord », ou ''. */
function mode() {
  const v = String(process.env.SUIVI_COMPLET || '').trim().toLowerCase();
  if (v === 'testeurs' || v === 'accord') return v;
  if (v === 'true') return process.env.NODE_ENV === 'production' ? 'testeurs' : 'tous';
  return '';
}

function estActif() {
  return mode() !== '';
}

/* Le visiteur a-t-il accepté « Mesure d'audience » (cookie du bandeau,
   public/js/consent-banner.js) ? */
function accordAudience(cookies) {
  try {
    const c = JSON.parse(cookies.cpf_consent || 'null');
    return !!(c && c.version === 1 && c.analytics === true);
  } catch (_) {
    return false;
  }
}

function niveau(req) {
  const m = mode();
  if (m === 'tous') return 'complet';
  if (!m) return '';
  const cookies = lireCookies(req);
  if (cookies[COOKIE_TESTEUR] === '1') return 'complet';
  if (m === 'accord' && accordAudience(cookies)) return 'accord';
  return '';
}

/* Ce navigateur est-il suivi ? */
function estSuivi(req) {
  return niveau(req) !== '';
}

/* Clé du lien « testeur » à envoyer : tirée du secret de session, rien à
   ajouter dans Render. */
function cleTesteur() {
  const secret = process.env.SESSION_SECRET || 'dev_secret_change_me';
  return crypto.createHmac('sha256', secret).update('suivi-complet-testeur').digest('hex').slice(0, 32);
}

function cleValide(cle) {
  const attendue = Buffer.from(cleTesteur());
  const recue = Buffer.from(String(cle || ''));
  return recue.length === attendue.length && crypto.timingSafeEqual(recue, attendue);
}

function activerTesteur(req, res) {
  poserCookie(res, COOKIE_TESTEUR, '1', DUREE_TESTEUR_S, req);
}

function arreterTesteur(req, res) {
  for (const nom of [COOKIE_TESTEUR, COOKIE_SESSION]) poserCookie(res, nom, '', 0, req);
}

/* Plafond de tout le suivi (Mo, SUIVI_PLAFOND_MO, 300 par défaut), mesuré
   sur les quatre collections : au-delà de 70 %, plus de replays (les actions
   continuent) ; à 100 %, plus rien n'est noté. Ça repart tout seul quand les
   données les plus anciennes expirent (SUIVI_RETENTION_JOURS). La base sert
   aussi les commandes : le suivi ne doit jamais la remplir. */
const COLLECTIONS_SUIVI = ['suivi_visiteurs', 'suivi_sessions', 'suivi_evenements', 'suivi_replays'];
function plafondOctets() {
  return (Number(process.env.SUIVI_PLAFOND_MO) || 300) * 1024 * 1024;
}
let tailleSuivi = { t: 0, octets: 0 };
async function stockage(db, forcer = false) {
  if (forcer || Date.now() - tailleSuivi.t > 60e3) {
    let octets = 0;
    for (const nom of COLLECTIONS_SUIVI) {
      try {
        const [s] = await db.collection(nom).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
        octets += (s && s.storageStats && (s.storageStats.size + (s.storageStats.totalIndexSize || 0))) || 0;
      } catch (_) { /* collection pas encore créée */ }
    }
    const avant = tailleSuivi.octets;
    for (const [seuil, quoi] of [[0.7, 'replays arrêtés'], [1, 'suivi arrêté']]) {
      if (octets > seuil * plafondOctets() && avant <= seuil * plafondOctets()) {
        console.warn(`[suivi] ${Math.round(octets / 1048576)} Mo / ${Math.round(plafondOctets() / 1048576)} Mo : ${quoi} jusqu'à l'expiration des plus anciennes données`);
      }
    }
    tailleSuivi = { t: Date.now(), octets };
  }
  return { octets: tailleSuivi.octets, plafond: plafondOctets() };
}
async function replaysAuPlafond(db) {
  const s = await stockage(db);
  return s.octets > 0.7 * s.plafond;
}
async function suiviAuPlafond(db) {
  const s = await stockage(db);
  return s.octets > s.plafond;
}

function nouvelId(prefixe) {
  return prefixe + crypto.randomBytes(12).toString('hex');
}

function idValide(id, prefixe) {
  return typeof id === 'string' && ID_RE.test(id) && (!prefixe || id[0] === prefixe);
}

function lireCookies(req) {
  const out = {};
  const brut = (req && req.headers && req.headers.cookie) || '';
  for (const part of String(brut).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || out[k] !== undefined) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

/* ---------- Données sensibles : jamais gardées ---------- */

const SENSIBLE_RE = /pass|pwd|mdp|motdepasse|cvc|cvv|csc|cc-?num|cc-?csc|cc-?exp|card-?number|cardnumber|numero-?carte|iban|bic|token|csrf|secret|otp|2fa|totp/i;

function estSensible(...noms) {
  return noms.some((n) => typeof n === 'string' && n && SENSIBLE_RE.test(n));
}

function masquerCorps(corps) {
  if (!corps || typeof corps !== 'object') return null;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(corps)) {
    if (n++ >= 60) break;
    if (estSensible(k)) { out[k] = '••••'; continue; }
    if (v === null || v === undefined) { out[k] = v; continue; }
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    out[k] = s.length > 300 ? s.slice(0, 300) + '…' : s;
  }
  return out;
}

/* ---------- Navigateur, système, type d'appareil ---------- */

function analyserUA(ua) {
  const s = String(ua || '');
  let navigateur = 'Autre';
  let version = '';
  const essais = [
    [/Edg(?:e|A|iOS)?\/([\d.]+)/, 'Edge'],
    [/OPR\/([\d.]+)/, 'Opera'],
    [/SamsungBrowser\/([\d.]+)/, 'Samsung Internet'],
    [/Electron\/([\d.]+)/, 'Electron'],
    [/FxiOS\/([\d.]+)/, 'Firefox'],
    [/Firefox\/([\d.]+)/, 'Firefox'],
    [/CriOS\/([\d.]+)/, 'Chrome'],
    [/Chrome\/([\d.]+)/, 'Chrome'],
    [/Version\/([\d.]+).*Safari\//, 'Safari'],
  ];
  for (const [re, nom] of essais) {
    const m = s.match(re);
    if (m) { navigateur = nom; version = m[1].split('.')[0]; break; }
  }
  let os = 'Autre';
  let m;
  if ((m = s.match(/iPhone OS (\d+)/)) || (m = s.match(/iPad; CPU OS (\d+)/))) os = 'iOS ' + m[1];
  else if ((m = s.match(/Android (\d+(?:\.\d+)?)/))) os = 'Android ' + m[1];
  else if (/Windows NT 10/.test(s)) os = 'Windows 10/11';
  else if ((m = s.match(/Windows NT ([\d.]+)/))) os = 'Windows ' + m[1];
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Mac OS X/.test(s)) os = 'macOS';
  else if (/Linux/.test(s)) os = 'Linux';
  let type = 'ordinateur';
  if (/iPad|Tablet|PlayBook|Silk/i.test(s) || (/Android/.test(s) && !/Mobile/.test(s))) type = 'tablette';
  else if (/Mobi|iPhone|iPod|Android/i.test(s)) type = 'mobile';
  return { navigateur, version, os, type };
}

/* ---------- Source de la visite ---------- */

function sourceDeLaPage(d, hoteSite) {
  if (!d || typeof d !== 'object') return null;
  const p = (d.parametres && typeof d.parametres === 'object') ? d.parametres : {};
  const txt = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
  const referrer = txt(d.referrer);
  const out = {
    utmSource: txt(p.utm_source), utmMedium: txt(p.utm_medium), utmCampaign: txt(p.utm_campaign),
    utmContent: txt(p.utm_content), utmTerm: txt(p.utm_term),
    gclid: txt(p.gclid), fbclid: txt(p.fbclid), msclkid: txt(p.msclkid),
    referrer,
    hoteReferent: refererHost(referrer),
    canal: '',
  };
  if (out.gclid || /cpc|ppc|paid/i.test(out.utmMedium)) out.canal = 'publicité';
  else if (out.fbclid) out.canal = 'réseaux sociaux';
  else if (out.utmSource) out.canal = 'campagne';
  else {
    const c = classifyReferrer(referrer, hoteSite);
    out.canal = { organic: 'recherche Google / moteurs', ai: 'assistant IA', referral: 'site référent', internal: 'interne', payment: 'retour paiement', direct: 'accès direct' }[c] || c;
  }
  return out;
}

function libelleSource(s) {
  if (!s) return '—';
  if (s.utmSource) return [s.utmSource, s.utmMedium, s.utmCampaign].filter(Boolean).join(' / ');
  if (s.canal === 'site référent' && s.hoteReferent) return s.hoteReferent;
  return s.canal || '—';
}

/* ---------- Identité (ce que le visiteur a saisi) ---------- */

function identiteDepuisChamp(nom, type, autocomplete, valeur) {
  const v = typeof valeur === 'string' ? valeur.trim() : '';
  if (!v || v.length > 200) return null;
  const n = `${nom || ''} ${autocomplete || ''}`.toLowerCase();
  if (type === 'email' || /e-?mail|courriel/.test(n)) return /@/.test(v) ? { email: v.toLowerCase() } : null;
  if (type === 'tel' || /phone|tel|portable|mobile/.test(n)) return { telephone: v };
  if (/given-name|first.?name|prenom|prénom/.test(n)) return { prenom: v };
  if (/family-name|last.?name|\bnom\b|^nom|lastname|surname/.test(n)) return { nom: v };
  if (/postal|zip|code.?postal|cp\b/.test(n)) return { codePostal: v };
  if (/city|ville|address-level2/.test(n)) return { ville: v };
  return null;
}

/* ---------- Collecte ---------- */

/* Copie sans clé « $… » ni point : les données viennent du navigateur et
   vont telles quelles en base. */
function nettoyer(v, profondeur = 0) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'string' && v.length > 5000) return v.slice(0, 5000) + '…';
    return typeof v === 'function' || typeof v === 'symbol' ? null : v;
  }
  if (profondeur > 6) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => nettoyer(x, profondeur + 1));
  const out = {};
  let n = 0;
  for (const [k, x] of Object.entries(v)) {
    if (n++ >= 100) break;
    out[String(k).replace(/^\$/, '＄').replace(/\./g, '．').slice(0, 100)] = nettoyer(x, profondeur + 1);
  }
  return out;
}

function tronquer(d) {
  if (d === undefined || d === null) return null;
  try {
    d = nettoyer(d);
    const s = JSON.stringify(d);
    if (s.length <= MAX_DONNEES) return d;
    return { tronque: true, extrait: s.slice(0, MAX_DONNEES) };
  } catch (_) {
    return null;
  }
}

function dateClient(t, maintenant) {
  const n = Number(t);
  if (!Number.isFinite(n)) return new Date(maintenant);
  if (Math.abs(n - maintenant) > 24 * 3600 * 1000) return new Date(maintenant);
  return new Date(n);
}

function lireCorps(buffer, compresse) {
  if (!buffer || !buffer.length) return null;
  let brut = buffer;
  // 50 Mo décompressés au plus : le serveur en ligne n'a que 512 Mo de mémoire.
  if (compresse) brut = zlib.gunzipSync(buffer, { maxOutputLength: 50 * 1024 * 1024 });
  const obj = JSON.parse(brut.toString('utf8'));
  return obj && typeof obj === 'object' ? obj : null;
}

function contexteServeur(req) {
  const s = (req && req.session) || {};
  const ua = String((req && req.headers && req.headers['user-agent']) || '').slice(0, 500);
  const user = s.user && typeof s.user === 'object' ? s.user : null;
  const cart = s.cart && s.cart.items ? s.cart.items : null;
  const articles = cart ? Object.values(cart).reduce((n, it) => n + (Number(it && it.quantity) || 0), 0) : 0;
  return {
    ip: ipDuVisiteur(req) || '',
    ua,
    robot: estRobot(ua),
    admin: !!(s.admin && typeof s.admin === 'object'),
    user: user ? {
      userId: user._id ? String(user._id) : '',
      email: typeof user.email === 'string' ? user.email.toLowerCase() : '',
      prenom: typeof user.firstName === 'string' ? user.firstName : '',
      nom: typeof user.lastName === 'string' ? user.lastName : '',
    } : null,
    panierArticles: articles,
  };
}

/* Mises à jour en « pipeline » (valeur posée seulement si absente, max/min
   de dates…). Toute valeur venue du navigateur passe par $literal : une
   chaîne « $champ » ou un objet { $function: … } n'y est jamais évalué. */
const lit = (v) => ({ $literal: v === undefined ? null : v });
const plus = (champ, n) => ({ $add: [{ $ifNull: [`$${champ}`, 0] }, lit(Number(n) || 0)] });
const siAbsent = (champ, valeur) => ({ $ifNull: [`$${champ}`, lit(valeur)] });
const plusTard = (champ, date) => ({ $max: [{ $ifNull: [`$${champ}`, lit(date)] }, lit(date)] });
const plusTot = (champ, date) => ({ $min: [{ $ifNull: [`$${champ}`, lit(date)] }, lit(date)] });

/* Met à jour session puis visiteur. `resume` : ce que la collecte a appris. */
async function majSessionEtVisiteur(db, vid, sid, resume, ctx) {
  const { debut, fin } = resume;
  const setSession = {
    visiteur: siAbsent('visiteur', vid),
    debut: plusTot('debut', debut),
    fin: plusTard('fin', fin),
    nbPages: plus('nbPages', resume.pages),
    nbClics: plus('nbClics', resume.clics),
    nbEvenements: plus('nbEvenements', resume.evenements),
    tempsActifMs: plus('tempsActifMs', resume.actifMs),
    ajoutsPanier: plus('ajoutsPanier', resume.ajoutsPanier),
    erreurs: plus('erreurs', resume.erreurs),
    replayEvenements: plus('replayEvenements', resume.replayNb),
    replayOctets: plus('replayOctets', resume.replayOctets),
    pageEntree: siAbsent('pageEntree', resume.pageEntree || null),
    referrer: siAbsent('referrer', resume.referrer || null),
    source: siAbsent('source', resume.source || null),
    appareil: siAbsent('appareil', resume.appareil || null),
    ip: siAbsent('ip', ctx.ip || null),
  };
  if (resume.pageSortie) setSession.pageSortie = lit(resume.pageSortie);
  if (resume.commande) setSession.commande = lit(resume.commande);
  const r = await db.collection('suivi_sessions').updateOne({ _id: sid }, [{ $set: setSession }], { upsert: true });
  const nouvelleSession = !!r.upsertedCount;

  const setVisiteur = {
    premiereVisite: plusTot('premiereVisite', debut),
    derniereVisite: plusTard('derniereVisite', fin),
    nbSessions: plus('nbSessions', nouvelleSession ? 1 : 0),
    nbPages: plus('nbPages', resume.pages),
    nbEvenements: plus('nbEvenements', resume.evenements),
    tempsTotalMs: plus('tempsTotalMs', resume.actifMs),
    premiereSource: siAbsent('premiereSource', resume.source || null),
    pageEntree: siAbsent('pageEntree', resume.pageEntree || null),
    ips: { $slice: [{ $setUnion: [{ $ifNull: ['$ips', lit([])] }, lit(ctx.ip ? [ctx.ip] : [])] }, -20] },
    estAdmin: { $or: [{ $ifNull: ['$estAdmin', false] }, lit(ctx.admin)] },
    // Robot : d'après le User-Agent (Googlebot, curl…). Un navigateur piloté
    // (navigator.webdriver) est seulement signalé « automatisé » sur sa fiche.
    estRobot: lit(!!ctx.robot),
    identite: { $ifNull: ['$identite', lit({})] },
    commandes: { $ifNull: ['$commandes', lit([])] },
  };
  if (ctx.ip) setVisiteur.derniereIp = lit(ctx.ip);
  if (ctx.ua) setVisiteur.userAgent = lit(ctx.ua);
  if (resume.appareil) setVisiteur.appareil = lit(resume.appareil);
  if (resume.empreinte) setVisiteur.empreinte = lit(resume.empreinte);
  if (resume.pageSortie) setVisiteur.dernierePage = lit(resume.pageSortie);
  if (resume.source && resume.source.canal && resume.source.canal !== 'interne' && resume.source.canal !== 'accès direct') {
    setVisiteur.derniereSource = lit(resume.source);
  }
  if (resume.panierCents) setVisiteur.panierCents = lit(resume.panierCents);
  if (resume.niveau) setVisiteur.niveau = lit(resume.niveau);
  if (ctx.panierArticles !== undefined) setVisiteur.panierArticles = lit(ctx.panierArticles);
  const etapes = [{ $set: setVisiteur }];
  const ident = { ...(resume.identite || {}) };
  if (ctx.user) {
    for (const [k, v] of Object.entries(ctx.user)) if (v) ident[k] = v;
  }
  const identSet = {};
  for (const [k, v] of Object.entries(ident)) if (v && /^[a-zA-Z]+$/.test(k)) identSet[`identite.${k}`] = lit(String(v).slice(0, 200));
  if (Object.keys(identSet).length) etapes.push({ $set: identSet });
  if (resume.commande) {
    etapes.push({ $set: { commandes: { $concatArrays: [{ $filter: { input: '$commandes', cond: { $ne: ['$$this.id', lit(resume.commande.id)] } } }, lit([resume.commande])] } } });
  }
  await db.collection('suivi_visiteurs').updateOne({ _id: vid }, etapes, { upsert: true });
  return { nouvelleSession };
}

/* Un visiteur dont le cookie avait été effacé mais pas le localStorage : le
   serveur lui a donné un nouvel identifiant à la première page, le navigateur
   a repris l'ancien. On rend à l'ancien ce qui avait été noté sous le nouveau. */
async function fusionner(db, ancien, nouveau) {
  if (!idValide(ancien, 'v') || !idValide(nouveau, 'v') || ancien === nouveau) return;
  const doublon = await db.collection('suivi_visiteurs').findOne({ _id: nouveau });
  if (!doublon) return;
  await db.collection('suivi_evenements').updateMany({ visiteur: nouveau }, { $set: { visiteur: ancien } });
  await db.collection('suivi_sessions').updateMany({ visiteur: nouveau }, { $set: { visiteur: ancien } });
  await db.collection('suivi_replays').updateMany({ visiteur: nouveau }, { $set: { visiteur: ancien } });
  await db.collection('suivi_visiteurs').updateOne({ _id: ancien }, [{ $set: {
    nbPages: plus('nbPages', doublon.nbPages || 0),
    nbEvenements: plus('nbEvenements', doublon.nbEvenements || 0),
    nbSessions: plus('nbSessions', doublon.nbSessions || 0),
    premiereVisite: plusTot('premiereVisite', doublon.premiereVisite || new Date()),
    identite: { $mergeObjects: [lit(doublon.identite || {}), { $ifNull: ['$identite', lit({})] }] },
    derniereVisite: plusTard('derniereVisite', doublon.derniereVisite || new Date()),
  } }], { upsert: true });
  await db.collection('suivi_visiteurs').deleteOne({ _id: nouveau });
}

/* Ce que le script du navigateur envoie (public/js/suivi-complet.js). */
async function ingerer(corps, req, maintenant = Date.now()) {
  if (!corps || typeof corps !== 'object') return { ok: false, raison: 'corps' };
  const { vid, sid, pid } = corps;
  if (!idValide(vid, 'v') || !idValide(sid, 's')) return { ok: false, raison: 'identifiants' };
  const page = idValide(pid, 'p') ? pid : '';
  const db = mongoose.connection.db;
  if (!db) return { ok: false, raison: 'base' };
  const ctx = contexteServeur(req);
  const hote = (req && req.hostname) || '';
  // « accord » : visiteur qui a seulement accepté la mesure d'audience. Le
  // serveur retire lui-même ce qui ne doit pas être gardé, quoi qu'envoie le
  // navigateur : texte tapé, texte collé ou copié, empreinte.
  const niv = niveau(req) || 'complet';
  const restreint = niv === 'accord';
  if (await suiviAuPlafond(db)) return { ok: false, raison: 'plafond' };

  if (corps.fusion) await fusionner(db, vid, corps.fusion);

  // Garde-fou : une visite appartient à un seul visiteur.
  const dejaVue = await db.collection('suivi_sessions').findOne({ _id: sid }, { projection: { visiteur: 1 } });
  if (dejaVue && dejaVue.visiteur && dejaVue.visiteur !== vid) return { ok: false, raison: 'session d’un autre visiteur' };

  const brut = Array.isArray(corps.ev) ? corps.ev.slice(0, MAX_EVENEMENTS) : [];
  const docs = [];
  const resume = {
    debut: new Date(maintenant), fin: new Date(maintenant), pages: 0, clics: 0, evenements: 0, actifMs: 0,
    ajoutsPanier: 0, erreurs: 0, replayNb: 0, replayOctets: 0, js: true,
    pageEntree: '', pageSortie: '', referrer: '', source: null, appareil: null, empreinte: '',
    identite: {}, commande: null, panierCents: 0,
  };
  let premier = Infinity;
  let dernier = -Infinity;

  for (const e of brut) {
    if (!e || typeof e.type !== 'string') continue;
    const type = e.type.slice(0, 40);
    const t = dateClient(e.t, maintenant);
    premier = Math.min(premier, t.getTime());
    dernier = Math.max(dernier, t.getTime());
    const chemin = typeof e.chemin === 'string' ? e.chemin.slice(0, 1000) : '';
    let d = e.d && typeof e.d === 'object' ? e.d : null;

    if (type === 'page_vue') {
      resume.pages += 1;
      if (!resume.pageEntree) resume.pageEntree = chemin;
      resume.pageSortie = chemin;
      if (d) {
        const src = sourceDeLaPage(d, hote);
        if (src && src.canal !== 'interne' && !resume.source) resume.source = src;
        if (!resume.referrer && d.referrer && src && src.canal !== 'interne') resume.referrer = String(d.referrer).slice(0, 500);
        d = { ...d, source: src };
      }
    } else if (type === 'clic') {
      resume.clics += 1;
      if (restreint && d && /^(input|textarea|select)$/.test(String(d.balise || ''))) d = { ...d, texte: '' };
    } else if (restreint && (type === 'colle' || type === 'copie') && d) {
      d = { ...d, texte: undefined };
    } else if (type === 'page_quittee' && d) {
      resume.actifMs += Math.max(0, Math.min(Number(d.actifMs) || 0, 6 * 3600 * 1000));
    } else if (type === 'erreur' || type === 'erreur_ressource') {
      resume.erreurs += 1;
    } else if (type === 'champ' && d) {
      if (restreint) {
        d = { ...d, valeur: undefined, rempli: !!(d.rempli || d.valeur) };
      } else {
        if (estSensible(d.nom, d.type, d.autocomplete, d.id)) d = { ...d, valeur: '••••' };
        const ident = identiteDepuisChamp(d.nom || d.id, d.type, d.autocomplete, d.valeur);
        if (ident) Object.assign(resume.identite, ident);
      }
    } else if (type === 'formulaire' && d && d.champs && typeof d.champs === 'object') {
      const champs = {};
      for (const [k, v] of Object.entries(d.champs)) {
        if (restreint) { champs[k] = v ? '(rempli)' : ''; continue; }
        champs[k] = estSensible(k) ? '••••' : v;
        const ident = identiteDepuisChamp(k, '', '', typeof v === 'string' ? v : '');
        if (ident) Object.assign(resume.identite, ident);
      }
      d = { ...d, champs };
    } else if (type === 'datalayer' && d) {
      const ev = d.evenement;
      const eco = d.valeurs && d.valeurs.ecommerce;
      if (ev === 'add_to_cart') resume.ajoutsPanier += 1;
      if ((ev === 'view_cart' || ev === 'begin_checkout') && eco && Number(eco.value) >= 0) resume.panierCents = Math.round(Number(eco.value) * 100);
      if (ev === 'purchase' && eco) {
        resume.commande = {
          id: String(eco.transaction_id || '').slice(0, 60),
          valeurCents: Math.round((Number(eco.value) || 0) * 100),
          articles: Array.isArray(eco.items) ? eco.items.length : 0,
          le: t,
        };
      }
    }
    docs.push({ visiteur: vid, session: sid, page, type, t, url: typeof e.url === 'string' ? e.url.slice(0, 1000) : '', chemin, donnees: tronquer(d) });
  }
  resume.evenements = docs.length;
  if (Number.isFinite(premier)) { resume.debut = new Date(premier); resume.fin = new Date(dernier); }

  if (corps.ap && typeof corps.ap === 'object') {
    const ap = tronquer(corps.ap);
    resume.appareil = { ...ap, ...analyserUA(ctx.ua) };
  }
  if (!restreint && typeof corps.fp === 'string' && /^[0-9a-z]{4,40}$/.test(corps.fp)) resume.empreinte = corps.fp;
  resume.niveau = niv;

  if (docs.length) await db.collection('suivi_evenements').insertMany(docs, { ordered: false });

  const rr = Array.isArray(corps.rr) ? corps.rr.slice(0, MAX_REPLAY) : [];
  if (rr.length && !(await replaysAuPlafond(db))) {
    const json = Buffer.from(JSON.stringify(rr));
    const gz = zlib.gzipSync(json);
    let t0 = Infinity;
    let t1 = -Infinity;
    for (const e of rr) {
      const ts = Number(e && e.timestamp) || 0;
      if (ts) { t0 = Math.min(t0, ts); t1 = Math.max(t1, ts); }
    }
    await db.collection('suivi_replays').insertOne({
      visiteur: vid, session: sid, page,
      t0: Number.isFinite(t0) ? t0 : maintenant, t1: Number.isFinite(t1) ? t1 : maintenant,
      nb: rr.length, gz, recuLe: new Date(maintenant),
    });
    resume.replayNb = rr.length;
    resume.replayOctets = gz.length;
  }

  await majSessionEtVisiteur(db, vid, sid, resume, ctx);
  return { ok: true, evenements: docs.length, replay: rr.length };
}

/* ---------- Requêtes vues par le serveur ---------- */

const NON_SUIVI_RE = /^\/(?:admin|comptable|api\/suivi|api\/analytics|suivi\/|media|uploads|sav-files|css|js|images|fonts|videos|favicon|robots\.txt|sitemap|google-merchant|\.well-known|mcp)/i;
const FICHIER_RE = /\.(css|js|map|ico|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|otf|mp4|webm|pdf|xml|txt|json)$/i;

function requeteSuivie(req) {
  const p = req.path || '';
  if (NON_SUIVI_RE.test(p) || FICHIER_RE.test(p)) return false;
  return true;
}

function estPageHtml(req) {
  return req.method === 'GET' && String(req.headers.accept || '').includes('text/html');
}

function poserCookie(res, nom, valeur, maxAge, req) {
  const securise = req && req.secure ? '; Secure' : '';
  const ligne = `${nom}=${encodeURIComponent(valeur)}; Path=/; Max-Age=${maxAge}; SameSite=Lax${securise}`;
  const deja = res.getHeader('Set-Cookie');
  if (!deja) res.setHeader('Set-Cookie', ligne);
  else res.setHeader('Set-Cookie', Array.isArray(deja) ? [...deja, ligne] : [deja, ligne]);
}

/* Middleware : identifie le visiteur dès la première page (cookies alt_vid et
   alt_sid), signale aux gabarits de charger le script, et note chaque
   requête une fois la réponse partie (statut, durée, adresse, formulaire). */
function middleware(req, res, next) {
  const m = mode();
  if (!m || !requeteSuivie(req)) return next();
  const niv = niveau(req);
  const html = estPageHtml(req);
  // Mode accord : le script est dans chaque page, mais il ne fait rien (ni
  // cookie, ni envoi) tant que le visiteur n'a pas accepté la mesure d'audience.
  if (html && (niv || m === 'accord')) {
    res.locals.suiviComplet = true;
    res.locals.suiviNiveau = niv || 'attente';
  }
  if (!niv) return next();
  const cookies = lireCookies(req);
  let vid = idValide(cookies[COOKIE_VISITEUR], 'v') ? cookies[COOKIE_VISITEUR] : '';
  let sid = idValide(cookies[COOKIE_SESSION], 's') ? cookies[COOKIE_SESSION] : '';
  if (html) {
    // Nouveau visiteur : toujours une nouvelle visite, même si un vieux
    // cookie de session traîne (cookies effacés en partie).
    if (!vid) { vid = nouvelId('v'); sid = ''; poserCookie(res, COOKIE_VISITEUR, vid, DUREE_VISITEUR_S, req); }
    if (!sid) sid = nouvelId('s');
    poserCookie(res, COOKIE_SESSION, sid, DUREE_SESSION_S, req);
  }
  if (!vid) return next();
  const debut = process.hrtime.bigint();
  const t = new Date();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - debut) / 1e6;
    noterRequete(req, res, { vid, sid, t, ms, niv }).catch((err) => {
      if (process.env.NODE_ENV !== 'test') console.warn('[suivi] requête non notée :', err.message);
    });
  });
  return next();
}

async function noterRequete(req, res, { vid, sid, t, ms, niv }) {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) return;
  if (await suiviAuPlafond(db)) return;
  const ctx = contexteServeur(req);
  const html = estPageHtml(req);
  const d = {
    methode: req.method,
    statut: res.statusCode,
    ms: Math.round(ms),
    ip: ctx.ip,
    referer: String(req.headers.referer || '').slice(0, 500),
    langue: String(req.headers['accept-language'] || '').slice(0, 120),
  };
  const loc = res.getHeader('Location');
  if (loc) d.redirection = String(loc).slice(0, 500);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Accord seul : le nom des champs envoyés, jamais leur contenu.
    d.corps = niv === 'accord'
      ? (req.body && typeof req.body === 'object' ? { champs: Object.keys(req.body).slice(0, 60).join(', ') } : null)
      : masquerCorps(req.body);
  }
  if (ctx.robot) d.robot = true;
  await db.collection('suivi_evenements').insertOne({
    visiteur: vid, session: sid || '', page: '', type: 'requete', t,
    url: String(req.originalUrl || '').slice(0, 1000), chemin: String(req.originalUrl || '').slice(0, 1000), donnees: d,
  });
  if (!sid) return;
  const resume = {
    debut: t, fin: t, pages: 0, clics: 0, evenements: 1, actifMs: 0, ajoutsPanier: 0, erreurs: res.statusCode >= 500 ? 1 : 0,
    replayNb: 0, replayOctets: 0, js: false,
    pageEntree: html ? String(req.originalUrl || '').slice(0, 1000) : '', pageSortie: '',
    referrer: '', source: null, appareil: null, empreinte: '', identite: {}, commande: null, panierCents: 0,
  };
  if (html && d.referer) {
    const src = sourceDeLaPage({ referrer: d.referer, parametres: req.query || {} }, req.hostname);
    if (src && src.canal !== 'interne') { resume.source = src; resume.referrer = d.referer; }
  }
  await majSessionEtVisiteur(db, vid, sid, resume, ctx);
}

/* ---------- Lecture pour le back-office ---------- */

const PERIODES = { '1h': 3600e3, '24h': 86400e3, '7j': 7 * 86400e3, '30j': 30 * 86400e3, tout: 0 };

function depuis(periode) {
  const ms = PERIODES[periode];
  return ms ? new Date(Date.now() - ms) : new Date(0);
}

function echapperRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function listerVisiteurs({ periode = '24h', q = '', robots = false, limite = 200 } = {}) {
  const SuiviVisiteur = require('../models/SuiviVisiteur');
  const filtre = { derniereVisite: { $gte: depuis(periode) } };
  if (!robots) filtre.estRobot = { $ne: true };
  if (q) {
    const rx = new RegExp(echapperRegex(q.trim()), 'i');
    filtre.$or = [{ _id: rx }, { 'identite.email': rx }, { 'identite.nom': rx }, { 'identite.prenom': rx }, { 'identite.telephone': rx }, { ips: rx }, { dernierePage: rx }, { pageEntree: rx }, { empreinte: rx }];
  }
  return SuiviVisiteur.find(filtre).sort({ derniereVisite: -1 }).limit(limite).lean();
}

async function statistiques(periode = '24h') {
  const SuiviSession = require('../models/SuiviSession');
  const SuiviVisiteur = require('../models/SuiviVisiteur');
  const d = depuis(periode);
  const [agg] = await SuiviSession.aggregate([
    { $match: { fin: { $gte: d } } },
    { $lookup: { from: 'suivi_visiteurs', localField: 'visiteur', foreignField: '_id', as: 'v' } },
    { $match: { 'v.estRobot': { $ne: true } } },
    { $group: {
      _id: null,
      sessions: { $sum: 1 },
      visiteurs: { $addToSet: '$visiteur' },
      pages: { $sum: '$nbPages' },
      clics: { $sum: '$nbClics' },
      duree: { $avg: { $subtract: ['$fin', '$debut'] } },
      uneSeulePage: { $sum: { $cond: [{ $lte: ['$nbPages', 1] }, 1, 0] } },
    } },
  ]);
  const enLigne = await SuiviVisiteur.countDocuments({ derniereVisite: { $gte: new Date(Date.now() - 2 * 60e3) }, estRobot: { $ne: true } });
  return {
    sessions: agg ? agg.sessions : 0,
    visiteurs: agg ? agg.visiteurs.length : 0,
    pages: agg ? agg.pages : 0,
    clics: agg ? agg.clics : 0,
    dureeMoyenneMs: agg ? Math.round(agg.duree || 0) : 0,
    rebond: agg && agg.sessions ? Math.round((agg.uneSeulePage / agg.sessions) * 100) : 0,
    enLigne,
  };
}

async function detailVisiteur(vid) {
  if (!idValide(vid, 'v')) return null;
  const SuiviVisiteur = require('../models/SuiviVisiteur');
  const SuiviSession = require('../models/SuiviSession');
  const visiteur = await SuiviVisiteur.findById(vid).lean();
  if (!visiteur) return null;
  const sessions = await SuiviSession.find({ visiteur: vid }).sort({ debut: -1 }).limit(100).lean();
  const memeAppareil = visiteur.empreinte
    ? await SuiviVisiteur.find({ empreinte: visiteur.empreinte, _id: { $ne: vid } }).select('_id derniereVisite identite nbSessions').sort({ derniereVisite: -1 }).limit(10).lean()
    : [];
  return { visiteur, sessions, memeAppareil };
}

async function evenementsSession(sid) {
  if (!idValide(sid, 's')) return [];
  const SuiviEvenement = require('../models/SuiviEvenement');
  return SuiviEvenement.find({ session: sid }).sort({ t: 1, _id: 1 }).limit(5000).lean();
}

async function replaySession(sid) {
  if (!idValide(sid, 's')) return [];
  const db = mongoose.connection.db;
  const morceaux = await db.collection('suivi_replays').find({ session: sid }).sort({ t0: 1, _id: 1 }).toArray();
  const tout = [];
  for (const m of morceaux) {
    try {
      const buf = m.gz && m.gz.buffer ? Buffer.from(m.gz.buffer) : m.gz;
      const evs = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
      for (const e of evs) tout.push(e);
    } catch (_) { /* morceau illisible : ignoré */ }
  }
  tout.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  return tout;
}

/* Au démarrage : index de conservation en place et à la bonne durée.
   - retire les anciens index qui bloquaient l'index d'expiration (même champ,
     autres options : « derniereVisite_1 » de la 1re version, « fin_1 »,
     « retention_30j ») ;
   - ajuste la durée si SUIVI_RETENTION_JOURS a changé (collMod). */
async function preparerIndex(connection) {
  if (!estActif()) return;
  const db = connection && connection.db;
  if (!db) return;
  const jours = Number(process.env.SUIVI_RETENTION_JOURS) || 30;
  const modeles = {
    suivi_visiteurs: require('../models/SuiviVisiteur'),
    suivi_sessions: require('../models/SuiviSession'),
    suivi_evenements: require('../models/SuiviEvenement'),
    suivi_replays: require('../models/SuiviReplay'),
  };
  for (const [nom, modele] of Object.entries(modeles)) {
    try {
      const col = db.collection(nom);
      const existants = await col.indexes().catch(() => []);
      for (const i of existants) {
        if (['derniereVisite_1', 'fin_1', 'retention_30j'].includes(i.name)) await col.dropIndex(i.name);
        if (i.name === 'retention' && i.expireAfterSeconds !== jours * 24 * 3600) {
          await db.command({ collMod: nom, index: { name: 'retention', expireAfterSeconds: jours * 24 * 3600 } });
        }
      }
      await modele.createIndexes();
    } catch (err) {
      console.warn(`[suivi] index de ${nom} :`, err.message);
    }
  }
}

async function toutEffacer() {
  const db = mongoose.connection.db;
  for (const c of ['suivi_visiteurs', 'suivi_sessions', 'suivi_evenements', 'suivi_replays']) {
    await db.collection(c).deleteMany({});
  }
}

/* ---------- Affichage d'un événement dans la chronologie ---------- */

function euros(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return n.toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
}

function duree(ms) {
  const s = Math.round((Number(ms) || 0) / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')}`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

const DL = {
  view_item: ['visibility', 'Fiche produit vue'],
  view_item_list: ['list', 'Liste de produits vue'],
  select_item: ['touch_app', 'Produit choisi dans une liste'],
  add_to_cart: ['add_shopping_cart', 'Ajout au panier'],
  remove_from_cart: ['remove_shopping_cart', 'Retrait du panier'],
  view_cart: ['shopping_cart', 'Panier ouvert'],
  begin_checkout: ['shopping_cart_checkout', 'Commande commencée'],
  add_shipping_info: ['local_shipping', 'Livraison renseignée'],
  add_payment_info: ['credit_card', 'Paiement choisi'],
  purchase: ['paid', 'Achat'],
  generate_lead: ['contact_mail', 'Demande envoyée'],
  whatsapp_click: ['chat', 'Clic WhatsApp'],
  phone_click: ['call', 'Clic téléphone'],
  email_click: ['mail', 'Clic e-mail'],
  sign_up: ['mark_email_read', 'Inscription newsletter'],
  cpf_consent_update: ['shield', 'Choix cookies'],
};

function decrireEvenement(e) {
  const d = e.donnees || {};
  const txt = (s, n = 90) => { const v = String(s || '').replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n) + '…' : v; };
  switch (e.type) {
    case 'page_vue':
      return { icone: 'description', ton: 'bleu', titre: `Page : ${txt(d.titre || e.chemin, 70)}`, detail: [e.chemin, d.navigation && d.navigation !== 'navigate' ? `(${d.navigation === 'reload' ? 'rechargée' : d.navigation === 'back_forward' ? 'retour arrière' : d.navigation})` : '', d.source && d.source.canal && d.source.canal !== 'interne' ? `· arrivée : ${libelleSource(d.source)}` : ''].filter(Boolean).join(' ') };
    case 'clic': {
      const quoi = txt(d.texte, 60) || d.balise || 'élément';
      return { icone: d.rage ? 'warning' : 'ads_click', ton: d.rage ? 'rouge' : 'gris', titre: d.rage ? `Clics répétés (énervement ?) sur « ${quoi} »` : `Clic sur « ${quoi} »`, detail: [d.lien ? `→ ${d.lien}` : '', d.selecteur ? `(${d.selecteur})` : '', d.x !== undefined ? `x ${d.x}, y ${d.y}` : ''].filter(Boolean).join(' ') };
    }
    case 'defilement':
      return { icone: 'arrow_downward', ton: 'gris', titre: `A descendu jusqu'à ${d.pourcent} % de la page`, detail: '' };
    case 'champ':
      return { icone: 'edit', ton: 'violet', titre: `A rempli « ${txt(d.label || d.nom || d.id, 50)} »${d.abandon ? ' (sans valider)' : ''}`, detail: d.valeur !== undefined && d.valeur !== null ? txt(d.valeur, 200) : 'contenu non enregistré (mesure d’audience)' };
    case 'formulaire':
      return { icone: 'send', ton: 'violet', titre: `Formulaire envoyé${d.nom || d.id ? ` « ${txt(d.nom || d.id, 40)} »` : ''}`, detail: [d.methode, d.action].filter(Boolean).join(' ') + (d.champs ? ' — ' + Object.entries(d.champs).map(([k, v]) => `${k} = ${txt(v, 60)}`).join(' · ') : '') };
    case 'copie':
      return { icone: 'content_copy', ton: 'gris', titre: 'A copié du texte', detail: txt(d.texte, 200) };
    case 'colle':
      return { icone: 'content_copy', ton: 'gris', titre: `A collé dans « ${txt(d.champ, 40)} »`, detail: txt(d.texte, 200) };
    case 'visibilite':
      return { icone: d.etat === 'hidden' ? 'visibility_off' : 'tab', ton: 'gris', titre: d.etat === 'hidden' ? 'A quitté l’onglet' : 'Est revenu sur l’onglet', detail: '' };
    case 'page_quittee':
      return { icone: 'logout', ton: 'gris', titre: `Quitte la page après ${duree(d.dureeMs)}`, detail: `actif ${duree(d.actifMs)} · descendu à ${d.defilementMax || 0} %${d.lcpMs ? ` · LCP ${(d.lcpMs / 1000).toFixed(1)} s` : ''}` };
    case 'perf':
      return { icone: 'speed', ton: 'gris', titre: `Page chargée en ${((d.chargeMs || d.domMs || 0) / 1000).toFixed(1)} s`, detail: `serveur ${d.ttfbMs || 0} ms · prête ${d.domMs || 0} ms${d.octets ? ` · ${Math.round(d.octets / 1024)} Ko` : ''}` };
    case 'erreur':
      return { icone: 'error', ton: 'rouge', titre: `Erreur JavaScript : ${txt(d.message, 80)}`, detail: [d.source, d.ligne ? `ligne ${d.ligne}` : ''].filter(Boolean).join(' ') };
    case 'erreur_ressource':
      return { icone: 'image', ton: 'rouge', titre: `Fichier introuvable (${d.balise || '?'})`, detail: txt(d.src, 200) };
    case 'console':
      return { icone: 'terminal', ton: 'rouge', titre: `Console (${d.niveau}) : ${txt(d.message, 80)}`, detail: '' };
    case 'selection':
      return { icone: 'format_quote', ton: 'gris', titre: 'A sélectionné du texte', detail: txt(d.texte, 200) };
    case 'redimension':
      return { icone: 'devices', ton: 'gris', titre: `Fenêtre redimensionnée : ${d.l} × ${d.h}`, detail: '' };
    case 'datalayer': {
      const [icone, nom] = DL[d.evenement] || ['code', `Événement « ${d.evenement} »`];
      const v = d.valeurs || {};
      const eco = v.ecommerce || {};
      const items = Array.isArray(eco.items) ? eco.items : [];
      let detail = items.map((i) => `${i.item_name || i.item_id}${i.quantity > 1 ? ` × ${i.quantity}` : ''}`).join(', ');
      if (eco.value !== undefined) detail += `${detail ? ' — ' : ''}${euros(eco.value)}`;
      if (eco.transaction_id) detail += ` — n° ${eco.transaction_id}`;
      if (d.evenement === 'cpf_consent_update' && v.cpf_consent) detail = `mesure ${v.cpf_consent.analytics ? 'oui' : 'non'} · publicité ${v.cpf_consent.ads ? 'oui' : 'non'}`;
      if (!detail && v.lead_type) detail = v.lead_type;
      const ton = d.evenement === 'purchase' ? 'vert' : /cart|checkout|lead|click/.test(d.evenement || '') ? 'orange' : 'bleu';
      return { icone, ton, titre: nom, detail };
    }
    case 'requete': {
      const corps = d.corps && Object.keys(d.corps).length ? ' — ' + Object.entries(d.corps).map(([k, v]) => `${k} = ${txt(v, 50)}`).join(' · ') : '';
      return { icone: 'link', ton: d.statut >= 400 ? 'rouge' : 'gris', titre: `Serveur : ${d.methode} ${txt(e.chemin, 60)} → ${d.statut} (${d.ms} ms)`, detail: (d.redirection ? `redirigé vers ${d.redirection}` : '') + corps };
    }
    default:
      return { icone: 'circle', ton: 'gris', titre: e.type, detail: txt(JSON.stringify(d), 200) };
  }
}

module.exports = {
  COOKIE_VISITEUR,
  COOKIE_SESSION,
  COOKIE_TESTEUR,
  PERIODES,
  stockage,
  mode,
  estActif,
  accordAudience,
  niveau,
  estSuivi,
  cleTesteur,
  cleValide,
  activerTesteur,
  arreterTesteur,
  nouvelId,
  idValide,
  lireCookies,
  estSensible,
  masquerCorps,
  analyserUA,
  sourceDeLaPage,
  libelleSource,
  identiteDepuisChamp,
  lireCorps,
  ingerer,
  middleware,
  requeteSuivie,
  listerVisiteurs,
  statistiques,
  detailVisiteur,
  evenementsSession,
  replaySession,
  preparerIndex,
  toutEffacer,
  decrireEvenement,
  duree,
  euros,
};
