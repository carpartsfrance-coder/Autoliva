const mongoose = require('mongoose');

/**
 * Où en est la lecture de la boîte contact@autoliva.com, dossier par dossier.
 *
 * Un document par dossier IMAP (`_id` = chemin, ex. « INBOX.Sent ») : le
 * dernier UID traité, et l'UIDVALIDITY qui va avec. Si le serveur change
 * d'UIDVALIDITY (dossier recréé), les anciens UID ne veulent plus rien dire :
 * on relit alors les 30 derniers jours, sans risque de doublon puisque chaque
 * mail est enregistré sous son Message-ID.
 *
 * Le document `_id: '__verrou__'` empêche deux instances Render de lire la
 * boîte en même temps (bail de quelques minutes, repris s'il expire).
 */
const mailboxSyncStateSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    uidValidity: { type: String, default: '' },
    lastUid: { type: Number, default: 0 },
    lastRunAt: { type: Date, default: null },
    lastError: { type: String, default: '' },
    /* Compteurs du dernier passage, pour le diagnostic. */
    lastStats: { type: Object, default: {} },
    /* Verrou entre instances. */
    lockedUntil: { type: Date, default: null },
    lockedBy: { type: String, default: '' },
  },
  { timestamps: true, collection: 'mailboxsyncstates' }
);

module.exports = mongoose.models.MailboxSyncState
  || mongoose.model('MailboxSyncState', mailboxSyncStateSchema);
