'use strict';

const mongoose = require('mongoose');

// Conservation (jours) : SUIVI_RETENTION_JOURS, 30 par défaut, 7 en ligne (render.yaml).
const RETENTION_JOURS = Number(process.env.SUIVI_RETENTION_JOURS) || 30;

/* Suivi complet (services/suiviComplet.js) : un visiteur = un navigateur,
   reconnu par le cookie alt_vid (13 mois, doublé en localStorage). Effacé
   RETENTION_JOURS après sa dernière visite. */
const suiviVisiteurSchema = new mongoose.Schema(
  {
    _id: { type: String }, // alt_vid
    premiereVisite: { type: Date, default: Date.now },
    derniereVisite: { type: Date, default: Date.now }, // index : celui de la conservation, plus bas
    niveau: { type: String, default: '' }, // « complet » (local, testeur) ou « accord » (mesure d'audience)
    nbSessions: { type: Number, default: 0 },
    nbPages: { type: Number, default: 0 },
    nbEvenements: { type: Number, default: 0 },
    tempsTotalMs: { type: Number, default: 0 },

    // Empreinte de l'appareil (canvas, WebGL, écran, fuseau…) : relie deux
    // identifiants vus sur le même appareil (navigation privée, cookies effacés).
    empreinte: { type: String, default: '', index: true },

    appareil: { type: mongoose.Schema.Types.Mixed, default: null },
    userAgent: { type: String, default: '' },
    ips: { type: [String], default: [] },
    derniereIp: { type: String, default: '' },

    premiereSource: { type: mongoose.Schema.Types.Mixed, default: null },
    derniereSource: { type: mongoose.Schema.Types.Mixed, default: null },
    pageEntree: { type: String, default: '' },
    dernierePage: { type: String, default: '' },

    // Ce que le visiteur a dit de lui (compte, formulaires, commande).
    identite: {
      email: { type: String, default: '' },
      telephone: { type: String, default: '' },
      prenom: { type: String, default: '' },
      nom: { type: String, default: '' },
      ville: { type: String, default: '' },
      codePostal: { type: String, default: '' },
      userId: { type: String, default: '' },
    },

    panierCents: { type: Number, default: 0 },
    panierArticles: { type: Number, default: 0 },
    commandes: { type: [mongoose.Schema.Types.Mixed], default: [] },
    estAdmin: { type: Boolean, default: false },
    estRobot: { type: Boolean, default: false },
  },
  { versionKey: false }
);

suiviVisiteurSchema.index({ 'identite.email': 1 });
suiviVisiteurSchema.index({ derniereVisite: 1 }, { expireAfterSeconds: RETENTION_JOURS * 24 * 3600, name: 'retention' });

module.exports = mongoose.models.SuiviVisiteur || mongoose.model('SuiviVisiteur', suiviVisiteurSchema, 'suivi_visiteurs');
