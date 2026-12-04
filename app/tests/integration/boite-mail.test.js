/**
 * Mails de la boîte contact@autoliva.com → journal des leads (04/12/2026).
 *
 * Lucas envoie ses devis et ses demandes de prix depuis la boîte, hors
 * back-office : ces mails n'apparaissaient pas sur le lead. Ce que ces tests
 * gardent :
 *   - rattachement par l'adresse du client, sinon par la plaque ou le VIN ;
 *   - jamais par l'adresse d'un fournisseur ; un mail fournisseur n'est
 *     rattaché que si la plaque ou le VIN du lead y est, et il ne compte ni
 *     comme contact client ni comme réponse du client ;
 *   - un mail n'est enregistré qu'une fois (Message-ID) ;
 *   - rien n'est rattaché quand rien ne correspond ;
 *   - la boîte est ouverte en LECTURE SEULE (EXAMINE) et seules des
 *     commandes de lecture sont envoyées ;
 *   - les mails ressortent dans le JSON du lead et dans getLead.
 *
 * Vrai MongoDB (mémoire), faux serveur IMAP : aucune vraie boîte n'est lue.
 */

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.MAILERSEND_API_KEY = '';
process.env.BREVO_API_KEY = '';

const AbandonedCart = require('../../src/models/AbandonedCart');
const MailboxSyncState = require('../../src/models/MailboxSyncState');
const boite = require('../../src/services/boiteMail');
const { actionsHumaines, derniereReponse } = require('../../src/services/leadWork');
const ctrl = require('../../src/controllers/abandonedCartAdminController');
const getLead = require('../../src/mcp/tools/getLead');

const NOW = new Date('2026-12-04T08:00:00Z');

function lead(extra) {
  return Object.assign({ sessionId: 's-' + Math.random().toString(36).slice(2), abandonedAt: new Date('2026-11-28T10:00:00Z'), items: [] }, extra);
}

/** Mail normalisé, tel que le produit la lecture IMAP. */
function mail(extra) {
  return Object.assign({
    messageId: '<' + Math.random().toString(36).slice(2) + '@autoliva.com>',
    dossier: 'INBOX.Sent',
    sens: 'sortant',
    date: new Date('2026-12-02T14:40:14Z'),
    de: { nom: 'AUTOLIVA.COM', adresse: 'contact@autoliva.com' },
    a: [], cc: [], cci: [],
    objet: '', texte: '', piecesJointes: [], entetes: {},
  }, extra);
}

async function journal(id) {
  const l = await AbandonedCart.findById(id).lean();
  return (l.communications || []).filter((c) => c.meta && c.meta.origine === 'boite_mail');
}

/* ── Faux serveur IMAP : ne connaît QUE des commandes de lecture. Toute
   commande d'écriture (drapeaux, déplacement, suppression) ferait planter
   le test faute de méthode. ── */
function fauxImap(dossiers) {
  const journalCmd = [];
  let ouvert = null;
  const client = {
    journalCmd,
    async connect() { journalCmd.push('connect'); },
    async logout() { journalCmd.push('logout'); },
    async getMailboxLock(chemin, opts) {
      journalCmd.push('open ' + chemin + (opts && opts.readOnly ? ' (EXAMINE)' : ' (SELECT)'));
      ouvert = dossiers[chemin];
      client.mailbox = { path: chemin, uidValidity: ouvert.uidValidity, uidNext: ouvert.uidNext };
      return { release() { journalCmd.push('release ' + chemin); } };
    },
    async search(critere, opts) {
      journalCmd.push('search ' + JSON.stringify(critere) + (opts && opts.uid ? ' uid' : ''));
      if (critere.since) return ouvert.messages.filter((m) => m.internalDate >= critere.since).map((m) => m.uid);
      const debut = Number(String(critere.uid).split(':')[0]);
      const r = ouvert.messages.filter((m) => m.uid >= debut).map((m) => m.uid);
      return r.length ? r : [ouvert.messages[ouvert.messages.length - 1].uid]; // quirk IMAP « n:* »
    },
    fetch(range, requete) {
      journalCmd.push('fetch ' + range + (requete.source ? ' source' : '') + ' envelope+bodyStructure');
      const uids = String(range).split(',').map(Number);
      const lot = ouvert.messages.filter((m) => uids.includes(m.uid));
      return (async function* () { for (const m of lot) yield m; })();
    },
    async download(uid, partie) {
      journalCmd.push('download ' + uid + ' ' + partie);
      const m = ouvert.messages.find((x) => String(x.uid) === String(uid));
      const { Readable } = require('node:stream');
      return { meta: {}, content: Readable.from([Buffer.from(m.texte, 'utf8')]) };
    },
  };
  return client;
}

function messageImap(uid, { de, a, objet, texte, date, pj, messageId, html }) {
  const enfants = [{ part: '1', type: html ? 'text/html' : 'text/plain', parameters: { charset: 'utf-8' } }];
  (pj || []).forEach((nom, i) => enfants.push({ part: String(i + 2), type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: nom } }));
  enfants.push({ part: String(enfants.length + 1), type: 'image/png', disposition: 'inline', id: '<image001.png@x>', dispositionParameters: { filename: 'image001.png' } });
  return {
    uid,
    internalDate: date,
    envelope: { date, subject: objet, messageId: messageId || '<m' + uid + '@x>', from: [de], to: a.map((x) => ({ address: x })) },
    bodyStructure: { type: 'multipart/mixed', childNodes: enfants },
    headers: Buffer.from(''),
    texte,
  };
}

test('boîte mail contact@ → journal des leads', async (t) => {
  const serveur = await MongoMemoryServer.create();
  await mongoose.connect(serveur.getUri());
  await AbandonedCart.syncIndexes();
  t.after(async () => { await mongoose.disconnect(); await serveur.stop(); });

  const clientDevis = await AbandonedCart.create(lead({ email: 'aabb89@example.com', firstName: 'Alain', captureSource: 'landing_moteurs', requested: { vehicle: 'Porsche Cayenne Turbo' } }));
  const ancienDuMemeClient = await AbandonedCart.create(lead({ email: 'aabb89@example.com', lastActivityAt: new Date('2026-06-01T10:00:00Z') }));
  const leadVin = await AbandonedCart.create(lead({ email: 'garage@example.com', captureSource: 'landing_boites', requested: { vin: 'WAUZZZ8R9AA110008' } }));
  const leadPlaque = await AbandonedCart.create(lead({ email: 'dom@example.com', captureSource: 'devis', requested: { plate: 'HH186HP' } }));

  await t.test('envoyé par Lucas au client : rattaché par l’adresse, sur le lead le plus récent', async () => {
    const m = mail({
      a: [{ nom: '', adresse: 'aabb89@example.com' }],
      objet: 'Votre devis – Moteur reconditionné Porsche Cayenne Turbo M48.50',
      texte: 'Bonjour,\n\nVoici votre devis en pièce jointe.\n\nLucas\n\nLe lun. 1 déc. 2026 à 10:00, Alain <aabb89@example.com> a écrit :\n> Bonjour, je cherche un moteur',
      piecesJointes: ['Devis-Autoliva-D-2026-2185.pdf'],
    });
    const r = await boite.traiterMessages([m]);
    assert.deepStrictEqual(r.stats, { lus: 1, ignores: 0, sansLead: 0, rattaches: 1, nouveaux: 1, dejaVus: 0 });
    const j = await journal(clientDevis._id);
    assert.strictEqual(j.length, 1);
    assert.strictEqual(j[0].sens, 'sortant');
    assert.strictEqual(j[0].canal, 'email');
    assert.strictEqual(j[0].par, 'AUTOLIVA.COM');
    assert.strictEqual(j[0].corps, 'Bonjour,\n\nVoici votre devis en pièce jointe.\n\nLucas', 'extrait sans l’historique cité');
    assert.deepStrictEqual(j[0].meta.piecesJointes, ['Devis-Autoliva-D-2026-2185.pdf']);
    assert.strictEqual(j[0].meta.rattachement, 'email');
    assert.strictEqual(j[0].meta.fournisseur, false);
    assert.strictEqual((await journal(ancienDuMemeClient._id)).length, 0, 'pas sur le vieux lead du même client');

    const lu = await AbandonedCart.findById(clientDevis._id).lean();
    assert.ok(actionsHumaines(lu).derniere, 'compte comme une prise de contact');
  });

  await t.test('enregistré une seule fois (Message-ID)', async () => {
    const m = mail({ messageId: '<unique-1@autoliva.com>', a: [{ adresse: 'dom@example.com' }], objet: 'Re: Votre devis', texte: 'Merci' });
    await boite.traiterMessages([m]);
    const r2 = await boite.traiterMessages([m]);
    assert.strictEqual(r2.stats.dejaVus, 1);
    assert.strictEqual(r2.stats.nouveaux, 0);
    assert.strictEqual((await journal(leadPlaque._id)).filter((c) => c.meta.messageId === '<unique-1@autoliva.com>').length, 1);
  });

  await t.test('fournisseur : jamais par son adresse, seulement par le VIN du lead', async () => {
    const demande = mail({
      a: [{ adresse: 'marian.doumbia@inter-matic.com' }], cc: [{ adresse: 'jose.florin@inter-matic.com' }],
      objet: 'Prix boîte 0B5 MNQ – VIN WAUZZZ8R9AA110008', texte: 'Bonjour, pouvez-vous me donner un prix ?',
    });
    const reponse = mail({
      dossier: 'INBOX', sens: 'entrant', de: { nom: '', adresse: 'marian.doumbia@inter-matic.com' },
      a: [{ adresse: 'contact@autoliva.com' }], objet: 'RE: Prix boîte 0B5 MNQ – VIN WAUZZZ8R9AA110008',
      texte: 'Disponible, 1 200 € HT.', piecesJointes: ['OV040488-1.pdf'],
    });
    const sansVehicule = mail({ a: [{ adresse: 'info@intermaticaragon.es' }], objet: 'Catalogue 2027', texte: 'Bonjour' });
    const r = await boite.traiterMessages([demande, reponse, sansVehicule]);
    assert.strictEqual(r.stats.rattaches, 2);
    assert.strictEqual(r.stats.ignores, 1, 'mail fournisseur sans plaque ni VIN : ignoré');

    const j = await journal(leadVin._id);
    assert.strictEqual(j.length, 2);
    assert.ok(j.every((c) => c.meta.fournisseur === true && c.meta.rattachement === 'vin'));
    const lu = await AbandonedCart.findById(leadVin._id).lean();
    assert.strictEqual(actionsHumaines(lu).derniere, null, 'demander un prix au fournisseur n’est pas contacter le client');
    assert.strictEqual(derniereReponse(lu), null, 'la réponse du fournisseur n’est pas celle du client');
  });

  await t.test('client qui écrit d’une autre adresse : rattaché par la plaque', async () => {
    const m = mail({
      dossier: 'INBOX', sens: 'entrant', de: { nom: 'Dom', adresse: 'bridge94@example.com' },
      a: [{ adresse: 'contact@autoliva.com' }], objet: 'Re: Votre devis – Différentiel arrière BMW Série 1 (HH-186-HP)',
      texte: 'Je confirme la commande.',
    });
    await boite.traiterMessages([m]);
    const j = (await journal(leadPlaque._id)).filter((c) => c.sens === 'entrant');
    assert.strictEqual(j.length, 1);
    assert.strictEqual(j[0].meta.rattachement, 'plaque');
    assert.strictEqual(j[0].par, 'Dom');
    const lu = await AbandonedCart.findById(leadPlaque._id).lean();
    assert.ok(derniereReponse(lu), 'réponse du client');
  });

  await t.test('rien ne correspond : rien n’est rattaché ; automatiques et internes ignorés', async () => {
    const avant = await AbandonedCart.countDocuments({ 'communications.meta.origine': 'boite_mail' });
    const r = await boite.traiterMessages([
      mail({ a: [{ adresse: 'piquerel@semepa.example' }], objet: 'ZAC BERTOIRE', texte: 'Le 186 km de route…' }),
      mail({ dossier: 'INBOX', sens: 'entrant', de: { adresse: 'aabb89@example.com' }, entetes: { 'list-unsubscribe': '<mailto:x>' }, objet: 'Newsletter' }),
      mail({ dossier: 'INBOX', sens: 'entrant', de: { adresse: 'aabb89@example.com' }, entetes: { 'auto-submitted': 'auto-replied' }, objet: 'Absent' }),
      mail({ dossier: 'INBOX', sens: 'entrant', de: { adresse: 'contact@autoliva.com' }, objet: 'copie à moi-même' }),
      mail({ dossier: 'INBOX', sens: 'entrant', de: { adresse: 'notifications-noreply@linkedin.com' }, objet: 'LinkedIn' }),
    ]);
    assert.strictEqual(r.stats.rattaches, 0);
    assert.strictEqual(r.stats.sansLead, 1);
    assert.strictEqual(r.stats.ignores, 4);
    assert.strictEqual(await AbandonedCart.countDocuments({ 'communications.meta.origine': 'boite_mail' }), avant);
  });

  await t.test('lecture IMAP : EXAMINE, 30 jours au premier passage, puis les nouveaux seulement', async () => {
    const dossiers = {
      'INBOX.Sent': {
        uidValidity: 77n, uidNext: 1850,
        messages: [
          messageImap(1700, { de: { name: 'AUTOLIVA.COM', address: 'contact@autoliva.com' }, a: ['garage@example.com'], objet: 'Trop ancien', texte: 'x', date: new Date('2026-10-01T10:00:00Z') }),
          messageImap(1841, { de: { name: 'AUTOLIVA.COM', address: 'contact@autoliva.com' }, a: ['garage@example.com'], objet: 'Facture boîte de vitesses', texte: 'Ci-joint la facture.', pj: ['Facture-F-2026-1418.pdf'], date: new Date('2026-12-03T10:14:13Z') }),
        ],
      },
      INBOX: {
        uidValidity: 12n, uidNext: 4513,
        messages: [
          messageImap(4512, { de: { name: 'Garage Martin', address: 'garage@example.com' }, a: ['contact@autoliva.com'], objet: 'Re: Facture', texte: '<p>Bien reçu,&nbsp;merci&nbsp;!</p>', html: true, date: new Date('2026-12-04T05:01:01Z') }),
        ],
      },
    };
    const imap = fauxImap(dossiers);

    const essai = await boite.synchroniserBoiteMail({ now: NOW, dryRun: true, creerClient: () => imap });
    assert.strictEqual(essai.ok, true, essai.erreur);
    assert.strictEqual(essai.stats.rattaches, 2);
    assert.strictEqual((await journal(leadVin._id)).length, 2, 'essai : rien d’écrit dans le lead');
    assert.strictEqual(await MailboxSyncState.countDocuments({ _id: { $ne: '__verrou__' } }), 0, 'essai : pas de curseur');

    const r = await boite.synchroniserBoiteMail({ now: NOW, creerClient: () => imap });
    assert.strictEqual(r.ok, true, r.erreur);
    assert.strictEqual(r.stats.nouveaux, 2);

    const j = await journal(leadVin._id);
    const facture = j.find((c) => c.objet === 'Facture boîte de vitesses');
    assert.deepStrictEqual(facture.meta.piecesJointes, ['Facture-F-2026-1418.pdf'], 'nom du PDF gardé, pas l’image de signature');
    const recu = j.find((c) => c.sens === 'entrant' && c.meta.fournisseur === false);
    assert.strictEqual(recu.corps, 'Bien reçu, merci !', 'HTML converti en texte');
    assert.strictEqual(recu.par, 'Garage Martin');
    assert.ok(!j.some((c) => c.objet === 'Trop ancien'), 'au-delà de 30 jours : pas repris');

    assert.ok(imap.journalCmd.filter((c) => c.startsWith('open')).every((c) => c.endsWith('(EXAMINE)')), 'dossiers ouverts en lecture seule');
    assert.ok(imap.journalCmd.some((c) => c.startsWith('search {"since"')), 'premier passage : depuis 30 jours');
    const sent = await MailboxSyncState.findById('INBOX.Sent').lean();
    assert.strictEqual(sent.lastUid, 1841);
    assert.strictEqual(sent.uidValidity, '77');

    // Deuxième passage : un nouveau mail, et seulement lui.
    dossiers['INBOX.Sent'].messages.push(messageImap(1842, { de: { name: 'Killian - Autoliva', address: 'contact@autoliva.com' }, a: ['garage@example.com'], objet: 'Suivi', texte: 'Colis parti.', date: new Date('2026-12-04T07:00:00Z') }));
    imap.journalCmd.length = 0;
    const r2 = await boite.synchroniserBoiteMail({ now: NOW, creerClient: () => imap });
    assert.strictEqual(r2.stats.lus, 1);
    assert.strictEqual(r2.stats.nouveaux, 1);
    assert.ok(imap.journalCmd.includes('search {"uid":"1842:*"} uid'));
    assert.ok(imap.journalCmd.some((c) => c === 'search {"uid":"4513:*"} uid'));

    // Troisième passage sans nouveau mail : le « n:* » renvoie le dernier, déjà vu.
    const r3 = await boite.synchroniserBoiteMail({ now: NOW, creerClient: () => imap });
    assert.strictEqual(r3.stats.lus, 0);
  });

  await t.test('deux instances : la seconde passe son tour', async () => {
    await MailboxSyncState.updateOne({ _id: '__verrou__' }, { $set: { lockedUntil: new Date(Date.now() + 60000), lockedBy: 'autre' } }, { upsert: true });
    const r = await boite.synchroniserBoiteMail({ now: new Date(), creerClient: () => fauxImap({}) });
    assert.strictEqual(r.ignore, 'deja_en_cours');
    await MailboxSyncState.updateOne({ _id: '__verrou__' }, { $set: { lockedUntil: null } });
  });

  await t.test('JSON du lead et getLead : les mails de la boîte y sont', async () => {
    const res = { code: 200, payload: null, status(c) { this.code = c; return this; }, json(p) { this.payload = p; return this; } };
    await ctrl.getAdminLeadDetail({ params: { id: String(leadVin._id) }, get: () => 'application/json', session: { admin: { firstName: 'Lucas' } } }, res, (e) => { throw e; });
    assert.strictEqual(res.code, 200);
    const comms = res.payload.cart.communications.filter((c) => c.origine === 'boite_mail');
    assert.ok(comms.length >= 3);
    assert.ok(comms.some((c) => c.de && c.de.adresse === 'garage@example.com'));
    assert.ok(comms.some((c) => c.piecesJointes.includes('Facture-F-2026-1418.pdf')));

    const sortie = await getLead.handler({ id: String(leadVin._id) });
    const texte = sortie.content[0].text;
    assert.ok(texte.includes('"source":"mailbox"'));
    assert.ok(texte.includes('Facture-F-2026-1418.pdf'));
    assert.ok(texte.includes('"supplier":true'));
  });
});

test('extrait : sans la signature de la boîte ni l’adresse doublée du webmail', () => {
  /* Forme réelle d'un mail de Lucas (version texte écrite par le webmail Hostinger). */
  const texte = [
    'Bonjour,',
    '',
    'Voici le lien vers la mécatronique compatible :',
    '',
    'https://autoliva.com/product/mecatronique-dq250/ ( https://autoliva.com/product/mecatronique-dq250/ )',
    '',
    'Cordialement,',
    '',
    '--',
    '',
    'Service Client Autoliva',
    '*Téléphone :* 04 65 84 85 39',
    '',
    'On Sun, Nov 29, 2026 at 6:01 PM paul canat <client@example.com> wrote:',
    '> Bonjour, mon VIN est VF1JZ090E44520270.',
  ].join('\n');
  assert.strictEqual(boite.extrait(texte),
    'Bonjour,\n\nVoici le lien vers la mécatronique compatible :\n\nhttps://autoliva.com/product/mecatronique-dq250/\n\nCordialement,');
  /* Le texte complet reste lu pour les plaques et VIN (citation comprise). */
  assert.deepStrictEqual(boite.identifiants(texte).vins, ['VF1JZ090E44520270']);
});
