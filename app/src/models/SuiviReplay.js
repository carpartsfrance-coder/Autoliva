'use strict';

const mongoose = require('mongoose');

// Conservation (jours) : SUIVI_RETENTION_JOURS, 30 par défaut, 7 en ligne (render.yaml).
const RETENTION_JOURS = Number(process.env.SUIVI_RETENTION_JOURS) || 30;

/* Enregistrement rrweb (rejouable comme une vidéo) : morceaux successifs,
   gardés compressés (gzip du JSON). */
const suiviReplaySchema = new mongoose.Schema(
  {
    visiteur: { type: String, required: true },
    session: { type: String, required: true },
    page: { type: String, default: '' },
    t0: { type: Number, default: 0 }, // horodatage rrweb du 1er événement (ms)
    t1: { type: Number, default: 0 },
    nb: { type: Number, default: 0 },
    gz: { type: Buffer, required: true },
    recuLe: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

suiviReplaySchema.index({ session: 1, t0: 1 });
suiviReplaySchema.index({ recuLe: 1 }, { expireAfterSeconds: RETENTION_JOURS * 24 * 3600, name: 'retention' });

module.exports = mongoose.models.SuiviReplay || mongoose.model('SuiviReplay', suiviReplaySchema, 'suivi_replays');
