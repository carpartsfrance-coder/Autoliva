#!/usr/bin/env node
/**
 * Lance à la main un passage de la boîte contact@autoliva.com → leads.
 *
 *   node scripts/sync-boite-mail.js            # ESSAI : lit la boîte, n'écrit RIEN
 *   node scripts/sync-boite-mail.js --apply    # range les mails dans les leads
 *
 * Lecture seule côté boîte dans les deux cas (EXAMINE + BODY.PEEK) : aucun
 * mail n'est marqué lu, déplacé ni supprimé.
 *
 * Variables : MONGODB_URI, MAILBOX_IMAP_USER, MAILBOX_IMAP_PASSWORD
 * (MAILBOX_SYNC_ENABLED n'est pas requis ici).
 */
require('dotenv').config();
const mongoose = require('mongoose');
const AbandonedCart = require('../src/models/AbandonedCart');
const { synchroniserBoiteMail } = require('../src/services/boiteMail');

(async () => {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI manquant');
  await mongoose.connect(process.env.MONGODB_URI);
  if (apply) await AbandonedCart.syncIndexes(); // index plaque / VIN
  const r = await synchroniserBoiteMail({ dryRun: !apply, forcer: true });
  console.log(apply ? 'MODE APPLY' : 'MODE ESSAI (rien n’est écrit)');
  if (r.ignore) console.log('Ignoré :', r.ignore);
  if (r.erreur) console.log('Erreur :', r.erreur);
  if (r.stats) console.log('Stats :', JSON.stringify(r.stats));
  (r.details || []).forEach((d) => {
    console.log([
      d.leadId, d.sens === 'entrant' ? 'reçu ' : 'envoyé', new Date(d.date).toISOString().slice(0, 16),
      'par ' + d.rattachement + (d.fournisseur ? ' (fournisseur)' : ''), d.de, '«' + d.objet + '»',
      d.piecesJointes.length ? '📎 ' + d.piecesJointes.join(', ') : '', d.nouveau ? '' : '(déjà là)',
    ].filter(Boolean).join(' | '));
  });
  await mongoose.disconnect();
  process.exit(r.ok === false ? 1 : 0);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
