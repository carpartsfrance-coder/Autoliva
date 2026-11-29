'use strict';

const mongoose = require('mongoose');

// Conservation (jours) : SUIVI_RETENTION_JOURS, 30 par défaut, 7 en ligne (render.yaml).
const RETENTION_JOURS = Number(process.env.SUIVI_RETENTION_JOURS) || 30;

/* Une session = une visite, close après 30 min sans activité (comme GA4). */
const suiviSessionSchema = new mongoose.Schema(
  {
    _id: { type: String }, // id de session (navigateur)
    visiteur: { type: String, required: true, index: true },
    debut: { type: Date, default: Date.now },
    fin: { type: Date, default: Date.now }, // index : celui de la conservation, plus bas
    dureeMs: { type: Number, default: 0 },
    tempsActifMs: { type: Number, default: 0 },
    nbPages: { type: Number, default: 0 },
    nbClics: { type: Number, default: 0 },
    nbEvenements: { type: Number, default: 0 },
    pageEntree: { type: String, default: '' },
    pageSortie: { type: String, default: '' },
    referrer: { type: String, default: '' },
    source: { type: mongoose.Schema.Types.Mixed, default: null },
    appareil: { type: mongoose.Schema.Types.Mixed, default: null },
    ip: { type: String, default: '' },
    replayEvenements: { type: Number, default: 0 },
    replayOctets: { type: Number, default: 0 },
    ajoutsPanier: { type: Number, default: 0 },
    commande: { type: mongoose.Schema.Types.Mixed, default: null },
    erreurs: { type: Number, default: 0 },
  },
  { versionKey: false }
);

suiviSessionSchema.index({ visiteur: 1, debut: -1 });
suiviSessionSchema.index({ fin: 1 }, { expireAfterSeconds: RETENTION_JOURS * 24 * 3600, name: 'retention' });

module.exports = mongoose.models.SuiviSession || mongoose.model('SuiviSession', suiviSessionSchema, 'suivi_sessions');
