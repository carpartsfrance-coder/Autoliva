'use strict';

const mongoose = require('mongoose');

// Conservation (jours) : SUIVI_RETENTION_JOURS, 30 par défaut, 7 en ligne (render.yaml).
const RETENTION_JOURS = Number(process.env.SUIVI_RETENTION_JOURS) || 30;

/* Chaque action d'un visiteur : page vue, clic, défilement, champ rempli,
   formulaire envoyé, copie, erreur JS, événement dataLayer (fiche vue, ajout
   au panier, achat), requête reçue par le serveur. */
const suiviEvenementSchema = new mongoose.Schema(
  {
    visiteur: { type: String, required: true },
    session: { type: String, default: '' },
    page: { type: String, default: '' }, // id de page vue
    type: { type: String, required: true },
    t: { type: Date, required: true }, // heure côté navigateur (ou serveur)
    url: { type: String, default: '' },
    chemin: { type: String, default: '' },
    donnees: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { versionKey: false }
);

suiviEvenementSchema.index({ session: 1, t: 1 });
suiviEvenementSchema.index({ visiteur: 1, t: -1 });
suiviEvenementSchema.index({ type: 1, t: -1 });
suiviEvenementSchema.index({ t: 1 }, { expireAfterSeconds: RETENTION_JOURS * 24 * 3600, name: 'retention' });

module.exports = mongoose.models.SuiviEvenement || mongoose.model('SuiviEvenement', suiviEvenementSchema, 'suivi_evenements');
