'use strict';

/**
 * Mails de la boîte contact@autoliva.com → journal des leads.
 *
 * ── POURQUOI ─────────────────────────────────────────────────────────────────
 *
 * Lucas envoie souvent ses devis et ses demandes de prix directement depuis la
 * boîte contact@autoliva.com (Hostinger), sans passer par le back-office. Ces
 * mails n'apparaissaient nulle part sur le lead : un dossier déjà traité par
 * mail restait « non traité », et quelqu'un d'autre recontactait le client.
 *
 * Ce module lit la boîte en IMAP, EN LECTURE SEULE, et range chaque mail dans
 * le journal `communications[]` du lead concerné — le même journal que les
 * mails du back-office, les SMS et les WhatsApp. Il apparaît donc partout où
 * ce journal est lu : la fiche du lead, son JSON, l'outil getLead du
 * connecteur, et la file « À traiter » (un mail de Lucas au client compte
 * comme une prise de contact, comme un mail parti du back-office).
 *
 * ── LECTURE SEULE ───────────────────────────────────────────────────────────
 *
 * Les dossiers sont ouverts avec EXAMINE (lecture seule côté serveur) et tout
 * est lu en BODY.PEEK : aucun mail n'est marqué comme lu, déplacé ni supprimé.
 * Seul le texte du message est téléchargé ; des pièces jointes, on ne garde
 * que le NOM (« Devis-Autoliva-D-2026-2185.pdf »), jamais le contenu.
 *
 * ── RATTACHEMENT ────────────────────────────────────────────────────────────
 *
 *   1. Par l'adresse du client : destinataire d'un mail envoyé, expéditeur
 *      d'un mail reçu.
 *   2. Sinon par la plaque (avec ou sans tirets) ou le VIN trouvés dans
 *      l'objet ou le texte — seulement s'ils correspondent à un lead existant.
 *   3. Sinon, rien : un mail qu'on ne sait pas rattacher n'est pas enregistré.
 *
 * Les fournisseurs (Inter-Matic, Asysum…) ne sont pas des clients : leur
 * adresse ne rattache jamais rien. Leurs mails sont rattachés au lead
 * uniquement si la plaque ou le VIN du lead y figure, marqués « fournisseur »,
 * et ne comptent ni comme contact client ni comme réponse du client.
 *
 * Chaque mail est enregistré une seule fois par lead, sous son Message-ID.
 */

const crypto = require('crypto');
const os = require('os');
const mongoose = require('mongoose');

const AbandonedCart = require('../models/AbandonedCart');
const MailboxSyncState = require('../models/MailboxSyncState');
const brand = require('../config/brand');

const ORIGINE = 'boite_mail';

/* Envoyés d'abord : si un même mail se trouve dans les deux dossiers (copie
   à soi-même), c'est la version « envoyé » qui est retenue. */
const DOSSIERS = [
  { chemin: 'INBOX.Sent', sens: 'sortant' },
  { chemin: 'INBOX', sens: 'entrant' },
];

const JOURS_REPRISE = 30;
/* Un passage ne traite pas plus de N mails par dossier : la reprise des
   30 jours se fait en quelques passages, sans bloquer le serveur. */
const MAX_PAR_DOSSIER = 250;
const MAX_EXTRAIT = 1000;
const MAX_TEXTE = 200000; // octets de texte téléchargés au plus par mail
const MAX_TEXTE_ANALYSE = 60000; // caractères où l'on cherche plaque et VIN
const DUREE_VERROU_MS = 9 * 60 * 1000;
const ID_VERROU = '__verrou__';

const DOMAINES_FOURNISSEURS = ['inter-matic.com', 'asysum.com', 'intermaticaragon.es'];
const DOMAINES_MAISON = Array.from(new Set(
  ['autoliva.com', 'carpartsfrance.fr', brand.DOMAIN].map((d) => String(d || '').toLowerCase().trim()).filter(Boolean)
));

/* ──────────────────────────────────────────────────────────────────────── */
/*  Configuration                                                            */
/* ──────────────────────────────────────────────────────────────────────── */

function trim(v) { return typeof v === 'string' ? v.trim() : ''; }

/**
 * Les identifiants viennent UNIQUEMENT de l'environnement (Render), jamais du
 * code. Sans MAILBOX_SYNC_ENABLED=true, le job ne fait rien : on peut
 * déployer d'abord, poser les variables ensuite.
 */
function config() {
  const user = trim(process.env.MAILBOX_IMAP_USER);
  const pass = typeof process.env.MAILBOX_IMAP_PASSWORD === 'string' ? process.env.MAILBOX_IMAP_PASSWORD : '';
  return {
    actif: process.env.MAILBOX_SYNC_ENABLED === 'true' && !!user && !!pass,
    host: trim(process.env.MAILBOX_IMAP_HOST) || 'imap.hostinger.com',
    port: Number(process.env.MAILBOX_IMAP_PORT) || 993,
    user,
    pass,
  };
}

/* ──────────────────────────────────────────────────────────────────────── */
/*  Adresses                                                                 */
/* ──────────────────────────────────────────────────────────────────────── */

function adresseNormalisee(a) {
  return trim(a && a.address).toLowerCase();
}

function domaine(adresse) {
  const i = String(adresse || '').lastIndexOf('@');
  return i >= 0 ? String(adresse).slice(i + 1).toLowerCase() : '';
}

function dansDomaines(adresse, domaines) {
  const d = domaine(adresse);
  return !!d && domaines.some((x) => d === x || d.endsWith('.' + x));
}

const estMaison = (adresse) => dansDomaines(adresse, DOMAINES_MAISON);
const estFournisseur = (adresse) => dansDomaines(adresse, DOMAINES_FOURNISSEURS);

/* Expéditeurs automatiques : notifications, newsletters, retours d'erreur,
   réponses d'absence. Ce ne sont pas des réponses de client. */
const EXPEDITEUR_AUTO_RE = /^(no-?reply|ne-?pas-?repondre|donotreply|do-not-reply|mailer-daemon|postmaster|notifications?|bounces?|newsletter)([+._-][^@]*)?@/i;

function estAutomatique(msg) {
  const h = msg.entetes || {};
  if (h['auto-submitted'] && !/^no\b/i.test(h['auto-submitted'])) return true;
  if (h['list-unsubscribe'] || h['list-id']) return true;
  if (/^(bulk|list|junk|auto_reply)$/i.test(trim(h.precedence))) return true;
  return EXPEDITEUR_AUTO_RE.test((msg.de && msg.de.adresse) || '');
}

/* ──────────────────────────────────────────────────────────────────────── */
/*  Texte                                                                    */
/* ──────────────────────────────────────────────────────────────────────── */

const ENTITES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", eacute: 'é', egrave: 'è', ecirc: 'ê',
  agrave: 'à', acirc: 'â', ccedil: 'ç', ocirc: 'ô', ucirc: 'û', ugrave: 'ù', icirc: 'î', iuml: 'ï',
  euro: '€', laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', hellip: '…', ndash: '–', mdash: '—',
};

/** HTML d'un mail → texte lisible (pour l'extrait et la recherche plaque/VIN). */
function htmlEnTexte(html) {
  return String(html || '')
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (m, n) => { const c = Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => { const c = parseInt(n, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; })
    .replace(/&([a-z]+);/gi, (m, n) => (Object.prototype.hasOwnProperty.call(ENTITES, n.toLowerCase()) ? ENTITES[n.toLowerCase()] : m))
    .replace(/[ \t ]+/g, ' ');
}

function tronquer(s, max) {
  const v = String(s == null ? '' : s).trim();
  return v.length <= max ? v : v.slice(0, max - 1).trim() + '…';
}

/* Débuts d'historique cité : à partir de là, ce n'est plus le nouveau message. */
const COUPURES_CITATION = [
  /^[ \t]*Le\s[^\n]{0,200}(?:\n[^\n]{0,200})?\sa\s+écrit\s*:/m,
  /^[ \t]*On\s[^\n]{0,200}(?:\n[^\n]{0,200})?\swrote\s*:/m,
  /^[ \t]*-{2,}\s*(Original Message|Message d'origine|Message d’origine|Ursprüngliche Nachricht)/mi,
  /^[ \t]*(De|From|Von)\s*:[^\n]+\n[ \t]*(Envoyé|Sent|Gesendet|Date)\s*:/mi,
  /^[ \t]*_{10,}[ \t]*$/m,
  /* Séparateur de signature (« -- » seul sur sa ligne) : la signature de la
     boîte (téléphone, horaires, slogan) n'apprend rien sur l'échange. */
  /^--[ \t]?$/m,
];

/**
 * Extrait lisible du message : le nouveau texte, sans l'historique cité,
 * limité à 1 000 caractères. Le texte complet sert à la recherche plaque/VIN,
 * il n'est pas conservé.
 */
function extrait(texte) {
  const brut = String(texte || '').replace(/\r\n?/g, '\n');
  let t = brut;
  let fin = t.length;
  COUPURES_CITATION.forEach((rx) => {
    const m = rx.exec(t);
    if (m && m.index > 0 && m.index < fin) fin = m.index;
  });
  t = t.slice(0, fin)
    /* Le webmail écrit « https://… ( https://… ) » dans la version texte. */
    .replace(/(https?:\/\/\S+) \( \1 \)/g, '$1')
    .split('\n').filter((l) => !/^\s*>/.test(l)).join('\n')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!t) t = brut.replace(/\n{3,}/g, '\n\n').trim();
  return tronquer(t, MAX_EXTRAIT);
}

/* ──────────────────────────────────────────────────────────────────────── */
/*  Plaques et VIN                                                           */
/* ──────────────────────────────────────────────────────────────────────── */

/* SIV (depuis 2009) : AB-123-CD, AB123CD, AB 123 CD, en majuscules ou non. */
const SIV_RE = /\b([A-Z]{2})[ \t-]?(\d{3})[ \t-]?([A-Z]{2})\b/gi;
/* FNI (avant 2009) : 1234 AB 56. En majuscules seulement : en minuscules,
   « 12 h 30 » ou « 2 j 15 » auraient la même forme. */
const FNI_RE = /\b(\d{1,4})[ \t-]?([A-Z]{1,3})[ \t-]?(\d{2}|2A|2B)\b/g;
/* VIN : 17 caractères, sans I, O ni Q. */
const VIN_RE = /\b[A-HJ-NPR-Z0-9]{17}\b/gi;

function normaliserPlaque(v) {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Plaques et VIN présents dans un texte. Ce ne sont que des candidats : seuls
 * ceux qui correspondent à un lead existant servent au rattachement, ce qui
 * neutralise les faux positifs (« Le 186 km » a la forme d'une plaque).
 */
function identifiants(texte) {
  const t = String(texte || '');
  const plaques = new Map();
  for (const m of t.matchAll(SIV_RE)) {
    const segs = [m[1].toUpperCase(), m[2], m[3].toUpperCase()];
    plaques.set(segs.join(''), segs);
  }
  for (const m of t.matchAll(FNI_RE)) {
    const segs = [m[1], m[2], m[3]];
    plaques.set(segs.join(''), segs);
  }
  const vins = new Set();
  for (const m of t.matchAll(VIN_RE)) {
    const v = m[0].toUpperCase();
    if (/\d/.test(v) && /[A-Z]/.test(v)) vins.add(v);
  }
  return { plaques: Array.from(plaques.values()), vins: Array.from(vins) };
}

/* Graphies sous lesquelles une plaque peut être stockée sur un lead. */
function variantesPlaque(segs) {
  const out = new Set();
  ['', '-', ' '].forEach((sep) => {
    const v = segs.join(sep);
    out.add(v);
    out.add(v.toLowerCase());
  });
  return Array.from(out);
}

/* ──────────────────────────────────────────────────────────────────────── */
/*  Analyse et rattachement                                                  */
/* ──────────────────────────────────────────────────────────────────────── */

/**
 * Ce qu'un mail permet de rattacher, avant toute requête en base.
 * @returns {{ignore: string|null, clients?: string[], fournisseur?: boolean, plaques?: string[][], vins?: string[]}}
 */
function analyser(msg) {
  const de = msg.de || {};
  if (msg.sens === 'entrant') {
    if (!de.adresse) return { ignore: 'sans_expediteur' };
    if (estMaison(de.adresse)) return { ignore: 'interne' };
    if (estAutomatique(msg)) return { ignore: 'automatique' };
  }
  const externes = msg.sens === 'sortant'
    ? []
      .concat(msg.a || [], msg.cc || [], msg.cci || [])
      .map((x) => x && x.adresse)
      .filter((x) => x && !estMaison(x))
    : [de.adresse];
  if (!externes.length) return { ignore: 'interne' };

  const clients = Array.from(new Set(externes.filter((x) => !estFournisseur(x))));
  const fournisseur = clients.length === 0;
  const { plaques, vins } = identifiants((msg.objet || '') + '\n' + String(msg.texte || '').slice(0, MAX_TEXTE_ANALYSE));
  if (!clients.length && !plaques.length && !vins.length) return { ignore: 'fournisseur_sans_vehicule' };
  return { ignore: null, clients, fournisseur, plaques, vins };
}

const CHAMPS_LEAD = '_id email archived lastActivityAt createdAt abandonedAt requested.plate requested.vin';

function ajouter(map, cle, lead) {
  if (!cle) return;
  const liste = map.get(cle) || [];
  if (!liste.some((l) => String(l._id) === String(lead._id))) liste.push(lead);
  map.set(cle, liste);
}

/**
 * Une seule requête pour tout un lot de mails : les leads qui portent l'une
 * des adresses, plaques ou VIN rencontrés. Les trois champs sont indexés.
 */
async function chargerIndex(analyses) {
  const emails = new Set();
  const plaques = new Set();
  const vins = new Set();
  analyses.forEach((a) => {
    (a.clients || []).forEach((e) => emails.add(e));
    (a.plaques || []).forEach((segs) => variantesPlaque(segs).forEach((v) => plaques.add(v)));
    (a.vins || []).forEach((v) => { vins.add(v); vins.add(v.toLowerCase()); });
  });

  const conditions = [];
  if (emails.size) conditions.push({ email: { $in: Array.from(emails) } });
  if (plaques.size) conditions.push({ 'requested.plate': { $in: Array.from(plaques) } });
  if (vins.size) conditions.push({ 'requested.vin': { $in: Array.from(vins) } });

  const index = { parEmail: new Map(), parPlaque: new Map(), parVin: new Map() };
  if (!conditions.length) return index;

  const leads = await AbandonedCart.find({ $or: conditions }).select(CHAMPS_LEAD).lean();
  leads.forEach((l) => {
    ajouter(index.parEmail, trim(l.email).toLowerCase(), l);
    const r = l.requested || {};
    ajouter(index.parPlaque, normaliserPlaque(r.plate), l);
    ajouter(index.parVin, normaliserPlaque(r.vin), l);
  });
  return index;
}

function recence(l) {
  const d = l.lastActivityAt || l.createdAt || l.abandonedAt;
  const t = d ? new Date(d).getTime() : 0;
  return Number.isNaN(t) ? 0 : t;
}

/* Le lead le plus pertinent : pas archivé, du même véhicule si possible,
   le plus récent. */
function meilleurLead(leads, memeVehicule) {
  return leads.slice().sort((x, y) => {
    const ax = x.archived ? 1 : 0;
    const ay = y.archived ? 1 : 0;
    if (ax !== ay) return ax - ay;
    const vx = memeVehicule && memeVehicule(x) ? 0 : 1;
    const vy = memeVehicule && memeVehicule(y) ? 0 : 1;
    if (vx !== vy) return vx - vy;
    return recence(y) - recence(x);
  })[0];
}

/**
 * Leads auxquels rattacher le mail : un par adresse client reconnue ; à
 * défaut, un seul par plaque/VIN. Jamais par l'adresse d'un fournisseur.
 * @returns {Array<{lead: object, rattachement: 'email'|'plaque'|'vin'}>}
 */
function choisirLeads(analyse, index) {
  const parVehicule = new Map();
  (analyse.vins || []).forEach((v) => {
    (index.parVin.get(v) || []).forEach((l) => parVehicule.set(String(l._id), { lead: l, rattachement: 'vin' }));
  });
  (analyse.plaques || []).forEach((segs) => {
    (index.parPlaque.get(segs.join('')) || []).forEach((l) => {
      if (!parVehicule.has(String(l._id))) parVehicule.set(String(l._id), { lead: l, rattachement: 'plaque' });
    });
  });

  const choix = new Map();
  if (!analyse.fournisseur) {
    (analyse.clients || []).forEach((adresse) => {
      const leads = index.parEmail.get(adresse) || [];
      if (!leads.length) return;
      const l = meilleurLead(leads, (x) => parVehicule.has(String(x._id)));
      choix.set(String(l._id), { lead: l, rattachement: 'email' });
    });
  }
  if (!choix.size && parVehicule.size) {
    const l = meilleurLead(Array.from(parVehicule.values()).map((x) => x.lead));
    choix.set(String(l._id), parVehicule.get(String(l._id)));
  }
  return Array.from(choix.values());
}

/** La ligne écrite dans `communications[]`. */
function ligneJournal(msg, analyse, rattachement) {
  const de = msg.de || {};
  const destinataires = [].concat(msg.a || [], msg.cc || [])
    .filter((x) => x && x.adresse)
    .map((x) => ({ nom: tronquer(x.nom, 80), adresse: x.adresse }))
    .slice(0, 10);
  return {
    canal: 'email',
    sens: msg.sens === 'entrant' ? 'entrant' : 'sortant',
    auto: false,
    objet: tronquer(msg.objet, 200),
    corps: extrait(msg.texte),
    gabarit: '',
    statut: 'envoye',
    motif: '',
    par: tronquer(de.nom || de.adresse || '', 60),
    at: msg.date instanceof Date && !Number.isNaN(msg.date.getTime()) ? msg.date : new Date(),
    meta: {
      origine: ORIGINE,
      messageId: msg.messageId,
      dossier: msg.dossier || '',
      de: { nom: tronquer(de.nom, 80), adresse: de.adresse || '' },
      a: destinataires,
      piecesJointes: (msg.piecesJointes || []).map((n) => tronquer(n, 120)).slice(0, 20),
      rattachement,
      fournisseur: !!analyse.fournisseur,
    },
  };
}

/** Écrit la ligne si ce Message-ID n'est pas déjà sur ce lead. */
async function enregistrer(leadId, ligne) {
  const r = await AbandonedCart.updateOne(
    { _id: leadId, 'communications.meta.messageId': { $ne: ligne.meta.messageId } },
    { $push: { communications: ligne } }
  );
  return (r.modifiedCount || 0) === 1;
}

/**
 * Rattache un lot de mails déjà lus (normalisés) à leurs leads.
 * Ne dépend pas d'IMAP : c'est ce que testent les tests et le script.
 *
 * @param {Array<object>} messages  mails normalisés (voir normaliserMessage)
 * @param {{dryRun?: boolean}} [opts]  dryRun : n'écrit rien, dit ce qui serait fait
 */
async function traiterMessages(messages, { dryRun = false } = {}) {
  const analyses = (messages || []).map((m) => ({ m, a: analyser(m) }));
  const index = await chargerIndex(analyses.filter((x) => !x.a.ignore).map((x) => x.a));
  const stats = { lus: analyses.length, ignores: 0, sansLead: 0, rattaches: 0, nouveaux: 0, dejaVus: 0 };
  const details = [];

  for (const { m, a } of analyses) {
    if (a.ignore) { stats.ignores += 1; continue; }
    const cibles = choisirLeads(a, index);
    if (!cibles.length) { stats.sansLead += 1; continue; }
    for (const c of cibles) {
      const ligne = ligneJournal(m, a, c.rattachement);
      const nouveau = dryRun ? true : await enregistrer(c.lead._id, ligne);
      stats.rattaches += 1;
      if (nouveau) stats.nouveaux += 1; else stats.dejaVus += 1;
      details.push({
        leadId: String(c.lead._id),
        rattachement: c.rattachement,
        fournisseur: !!a.fournisseur,
        sens: ligne.sens,
        date: ligne.at,
        objet: ligne.objet,
        de: ligne.meta.de.adresse,
        piecesJointes: ligne.meta.piecesJointes,
        nouveau,
      });
    }
  }
  return { stats, details };
}

/* ──────────────────────────────────────────────────────────────────────── */
/*  IMAP                                                                     */
/* ──────────────────────────────────────────────────────────────────────── */

function adressesEnveloppe(liste) {
  return (Array.isArray(liste) ? liste : [])
    .map((x) => ({ nom: trim(x && x.name), adresse: adresseNormalisee(x) }))
    .filter((x) => x.adresse);
}

/* En-têtes demandés au serveur (Buffer brut) → { nom: valeur }. */
function lireEntetes(buf) {
  const out = {};
  String(buf || '').replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).forEach((ligne) => {
    const i = ligne.indexOf(':');
    if (i > 0) out[ligne.slice(0, i).trim().toLowerCase()] = ligne.slice(i + 1).trim();
  });
  return out;
}

/**
 * Parcourt la structure MIME : la partie texte à lire (text/plain de
 * préférence) et les NOMS des pièces jointes. Les images incrustées d'une
 * signature (inline avec Content-ID) ne sont pas des pièces jointes.
 */
function parcourirStructure(racine) {
  let plain = null;
  let html = null;
  const piecesJointes = [];
  (function visite(n) {
    if (!n) return;
    if (Array.isArray(n.childNodes) && n.childNodes.length) { n.childNodes.forEach(visite); return; }
    const type = String(n.type || '').toLowerCase();
    const dispo = String(n.disposition || '').toLowerCase();
    const nom = trim((n.dispositionParameters && n.dispositionParameters.filename) || (n.parameters && n.parameters.name));
    const estTexte = type.startsWith('text/');
    if (nom && (dispo === 'attachment' || (!estTexte && !n.id))) { piecesJointes.push(nom); return; }
    if (!estTexte || dispo === 'attachment') return;
    const partie = n.part || '1';
    if (type === 'text/plain' && !plain) plain = partie;
    else if (type === 'text/html' && !html) html = partie;
  })(racine);
  return plain ? { partie: plain, html: false, piecesJointes } : { partie: html, html: !!html, piecesJointes };
}

async function lireFlux(flux, max) {
  const morceaux = [];
  let n = 0;
  for await (const c of flux) {
    if (n < max) morceaux.push(c);
    n += c.length;
  }
  return Buffer.concat(morceaux).subarray(0, max);
}

/** Message IMAP (enveloppe + texte) → forme commune utilisée par traiterMessages. */
function normaliserMessage(m, dossier, texte, piecesJointes) {
  const env = m.envelope || {};
  const de = adressesEnveloppe(env.from)[0] || { nom: '', adresse: '' };
  const date = env.date ? new Date(env.date) : (m.internalDate ? new Date(m.internalDate) : new Date());
  let messageId = trim(env.messageId);
  if (!messageId) {
    const empreinte = crypto.createHash('sha1')
      .update([dossier.chemin, de.adresse, date.toISOString(), env.subject || ''].join('|')).digest('hex');
    messageId = '<sans-id-' + empreinte + '@boite-mail>';
  }
  return {
    messageId,
    dossier: dossier.chemin,
    uid: m.uid,
    sens: dossier.sens,
    date,
    de,
    a: adressesEnveloppe(env.to),
    cc: adressesEnveloppe(env.cc),
    cci: adressesEnveloppe(env.bcc),
    objet: trim(env.subject),
    texte,
    piecesJointes,
    entetes: lireEntetes(m.headers),
  };
}

/**
 * Lit les nouveaux mails d'un dossier (ouvert en lecture seule), au plus
 * MAX_PAR_DOSSIER. Ne déplace pas le curseur : c'est l'appelant qui le fait,
 * une fois les mails rangés.
 */
async function lireDossier(client, dossier, now, etat) {
  const verrou = await client.getMailboxLock(dossier.chemin, { readOnly: true });
  try {
    const mb = client.mailbox || {};
    const uidValidity = String(mb.uidValidity || '');
    const reprise = !etat || etat.uidValidity !== uidValidity || !etat.lastUid;
    let uids;
    if (reprise) {
      const depuis = new Date(now.getTime() - JOURS_REPRISE * 86400000);
      uids = (await client.search({ since: depuis }, { uid: true })) || [];
    } else {
      uids = ((await client.search({ uid: (etat.lastUid + 1) + ':*' }, { uid: true })) || [])
        .filter((u) => u > etat.lastUid);
    }
    uids.sort((x, y) => x - y);
    const lot = uids.slice(0, MAX_PAR_DOSSIER);

    const bruts = [];
    if (lot.length) {
      const requete = {
        uid: true, envelope: true, bodyStructure: true, internalDate: true,
        headers: ['auto-submitted', 'list-unsubscribe', 'list-id', 'precedence'],
      };
      /* Aucune autre commande pendant ce fetch : imapflow l'interdit. */
      for await (const m of client.fetch(lot.join(','), requete, { uid: true })) bruts.push(m);
    }

    const messages = [];
    for (const m of bruts) {
      const { partie, html, piecesJointes } = parcourirStructure(m.bodyStructure);
      let texte = '';
      if (partie) {
        try {
          const { content } = await client.download(String(m.uid), partie, { uid: true, maxBytes: MAX_TEXTE });
          texte = (await lireFlux(content, MAX_TEXTE)).toString('utf8');
          if (html) texte = htmlEnTexte(texte);
        } catch (err) {
          /* Un texte illisible n'empêche pas de ranger le mail (objet, date,
             pièces jointes restent utiles). */
          texte = '';
        }
      }
      messages.push(normaliserMessage(m, dossier, texte, piecesJointes));
    }

    let dernierUid;
    if (lot.length) dernierUid = lot[lot.length - 1];
    else if (!reprise) dernierUid = etat.lastUid;
    else dernierUid = Math.max(Number(mb.uidNext || 1) - 1, 0);

    return { uidValidity, messages, dernierUid, restants: uids.length - lot.length };
  } finally {
    verrou.release();
  }
}

/* ──────────────────────────────────────────────────────────────────────── */
/*  Verrou entre instances                                                   */
/* ──────────────────────────────────────────────────────────────────────── */

async function prendreVerrou(now) {
  const proprio = os.hostname() + ':' + process.pid + ':' + now.getTime();
  try {
    const doc = await MailboxSyncState.findOneAndUpdate(
      { _id: ID_VERROU, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
      { $set: { lockedUntil: new Date(now.getTime() + DUREE_VERROU_MS), lockedBy: proprio } },
      { upsert: true, new: true }
    ).lean();
    return doc && doc.lockedBy === proprio ? proprio : null;
  } catch (err) {
    if (err && err.code === 11000) return null; // une autre instance le tient
    throw err;
  }
}

async function rendreVerrou(proprio) {
  await MailboxSyncState.updateOne({ _id: ID_VERROU, lockedBy: proprio }, { $set: { lockedUntil: null } }).catch(() => {});
}

/* ──────────────────────────────────────────────────────────────────────── */
/*  Passage complet                                                          */
/* ──────────────────────────────────────────────────────────────────────── */

function creerClientImap(cfg) {
  const { ImapFlow } = require('imapflow');
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: true,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false,
    socketTimeout: 120000,
  });
}

/**
 * Un passage : Envoyés puis Boîte de réception, nouveaux mails seulement
 * (les 30 derniers jours au premier lancement).
 *
 * @param {object} [opts]
 * @param {Date}    [opts.now]
 * @param {boolean} [opts.dryRun]  lit la boîte, n'écrit RIEN en base (ni lead, ni curseur)
 * @param {boolean} [opts.forcer]  ignore l'interrupteur MAILBOX_SYNC_ENABLED (script manuel) ; les identifiants restent requis
 * @param {Function} [opts.creerClient]  fabrique d'un client IMAP (tests)
 */
async function synchroniserBoiteMail({ now = new Date(), dryRun = false, forcer = false, creerClient } = {}) {
  const cfg = config();
  const aDesIdentifiants = !!(cfg.user && cfg.pass);
  if (!creerClient && !(cfg.actif || (forcer && aDesIdentifiants))) return { ok: true, ignore: 'non_configure' };
  if (mongoose.connection.readyState !== 1) return { ok: false, ignore: 'base_indisponible' };

  const proprio = dryRun ? 'essai' : await prendreVerrou(now);
  if (!proprio) return { ok: true, ignore: 'deja_en_cours' };

  const client = creerClient ? creerClient() : creerClientImap(cfg);
  const total = { lus: 0, ignores: 0, sansLead: 0, rattaches: 0, nouveaux: 0, dejaVus: 0, restants: 0 };
  const details = [];
  let dossierEnCours = '';
  try {
    await client.connect();
    for (const dossier of DOSSIERS) {
      dossierEnCours = dossier.chemin;
      const etat = await MailboxSyncState.findById(dossier.chemin).lean();
      const lu = await lireDossier(client, dossier, now, etat);
      const r = await traiterMessages(lu.messages, { dryRun });
      Object.keys(r.stats).forEach((k) => { total[k] += r.stats[k]; });
      total.restants += lu.restants;
      details.push(...r.details);
      if (!dryRun) {
        await MailboxSyncState.updateOne(
          { _id: dossier.chemin },
          { $set: { uidValidity: lu.uidValidity, lastUid: lu.dernierUid, lastRunAt: now, lastError: '', lastStats: Object.assign({ restants: lu.restants }, r.stats) } },
          { upsert: true }
        );
      }
    }
    return { ok: true, stats: total, details };
  } catch (err) {
    const message = (err && (err.responseText || err.message)) || String(err);
    if (!dryRun && dossierEnCours) {
      await MailboxSyncState.updateOne({ _id: dossierEnCours }, { $set: { lastError: tronquer(message, 300), lastRunAt: now } }, { upsert: true }).catch(() => {});
    }
    return { ok: false, erreur: message, stats: total, details };
  } finally {
    try { await client.logout(); } catch (e) { /* connexion déjà fermée */ }
    if (!dryRun) await rendreVerrou(proprio);
  }
}

module.exports = {
  ORIGINE,
  DOSSIERS,
  DOMAINES_FOURNISSEURS,
  config,
  synchroniserBoiteMail,
  traiterMessages,
  // exposés pour les tests
  analyser,
  identifiants,
  extrait,
  htmlEnTexte,
  parcourirStructure,
  normaliserMessage,
  estAutomatique,
};
