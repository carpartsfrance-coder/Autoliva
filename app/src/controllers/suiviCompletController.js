'use strict';

/* Suivi complet des visiteurs : collecte (public) et pages du back-office
   (/admin/suivi). Tout répond 404 sans SUIVI_COMPLET=true. */

const path = require('path');
const mongoose = require('mongoose');
const brand = require('../config/brand');
const suivi = require('../services/suiviComplet');

const RRWEB = path.join(__dirname, '..', '..', 'node_modules', 'rrweb', 'dist', 'rrweb.umd.min.cjs');
const LECTEUR_JS = path.join(__dirname, '..', '..', 'node_modules', 'rrweb-player', 'dist', 'rrweb-player.umd.min.cjs');
const LECTEUR_CSS = path.join(__dirname, '..', '..', 'node_modules', 'rrweb-player', 'dist', 'style.min.css');

function inactif(res) {
  return res.status(404).type('text/plain').send('Suivi complet inactif (SUIVI_COMPLET=true pour l’allumer).');
}

/* ---------- Public ---------- */

async function postCollecte(req, res) {
  if (!suivi.estActif()) return res.status(404).end();
  // En ligne : rien n'est gardé pour un navigateur qui n'est pas testeur.
  if (!suivi.estSuivi(req)) return res.status(204).end();
  if (mongoose.connection.readyState !== 1) return res.status(204).end();
  let corps;
  try {
    corps = suivi.lireCorps(req.body, req.query.z === '1');
  } catch (err) {
    return res.status(400).end();
  }
  try {
    await suivi.ingerer(corps, req);
  } catch (err) {
    console.warn('[suivi] collecte refusée :', err.message);
  }
  return res.status(204).end();
}

function envoyerFichier(fichier, type) {
  return (req, res) => {
    if (!suivi.estActif()) return inactif(res);
    res.type(type);
    res.set('Cache-Control', 'private, max-age=3600');
    return res.sendFile(fichier);
  };
}

/* Lien secret envoyé à un testeur : son navigateur est suivi pendant 90 jours. */
function getDevenirTesteur(req, res) {
  if (!suivi.estActif() || !suivi.cleValide(req.params.cle)) return res.status(404).type('text/plain').send('Lien invalide.');
  suivi.activerTesteur(req, res);
  res.set('Cache-Control', 'no-store');
  return res.redirect('/');
}

function getArreterTesteur(req, res) {
  if (!suivi.estActif()) return inactif(res);
  suivi.arreterTesteur(req, res);
  res.set('Cache-Control', 'no-store');
  return res.redirect('/');
}

const getRrweb = envoyerFichier(RRWEB, 'application/javascript');
const getLecteurJs = envoyerFichier(LECTEUR_JS, 'application/javascript');
const getLecteurCss = envoyerFichier(LECTEUR_CSS, 'text/css');

/* ---------- Back-office ---------- */

function periodeDe(req) {
  const p = typeof req.query.periode === 'string' ? req.query.periode : '24h';
  return Object.prototype.hasOwnProperty.call(suivi.PERIODES, p) ? p : '24h';
}

async function getListe(req, res, next) {
  if (!suivi.estActif()) return inactif(res);
  try {
    const periode = periodeDe(req);
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
    const robots = req.query.robots === '1';
    const direct = req.query.direct === '1';
    const dbOk = mongoose.connection.readyState === 1;
    const [visiteurs, stats, stockage] = dbOk
      ? await Promise.all([suivi.listerVisiteurs({ periode, q, robots }), suivi.statistiques(periode), suivi.stockage(mongoose.connection.db, true)])
      : [[], null, null];
    const site = (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    return res.render('admin/suivi-visiteurs', {
      title: `Admin - Suivi des visiteurs - ${brand.NAME}`,
      dbOk, visiteurs, stats, stockage, filtres: { periode, q, robots, direct },
      suivi,
      mode: suivi.mode(),
      ceNavigateurSuivi: suivi.estSuivi(req),
      lienTesteur: `${site}/suivi/testeur/${suivi.cleTesteur()}`,
      lienArret: `${site}/suivi/arreter`,
    });
  } catch (err) {
    return next(err);
  }
}

async function getVisiteur(req, res, next) {
  if (!suivi.estActif()) return inactif(res);
  try {
    const data = await suivi.detailVisiteur(req.params.vid);
    if (!data) return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    const choisie = data.sessions.find((s) => s._id === req.query.s) || data.sessions[0] || null;
    const evenements = choisie ? await suivi.evenementsSession(choisie._id) : [];
    return res.render('admin/suivi-visiteur', {
      title: `Admin - Visiteur ${data.visiteur._id.slice(1, 9)} - ${brand.NAME}`,
      ...data,
      choisie,
      evenements: evenements.map((e) => ({ ...e, vue: suivi.decrireEvenement(e) })),
      suivi,
    });
  } catch (err) {
    return next(err);
  }
}

async function getReplay(req, res, next) {
  if (!suivi.estActif()) return inactif(res);
  try {
    const evs = await suivi.replaySession(req.params.sid);
    res.set('Cache-Control', 'no-store');
    return res.json(evs);
  } catch (err) {
    return next(err);
  }
}

function postTesteur(req, res) {
  if (!suivi.estActif()) return inactif(res);
  if (req.body && req.body.arreter === '1') suivi.arreterTesteur(req, res);
  else suivi.activerTesteur(req, res);
  return res.redirect('/admin/suivi');
}

async function postEffacer(req, res, next) {
  if (!suivi.estActif()) return inactif(res);
  try {
    await suivi.toutEffacer();
    return res.redirect('/admin/suivi');
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  postCollecte,
  getDevenirTesteur,
  getArreterTesteur,
  postTesteur,
  getRrweb,
  getLecteurJs,
  getLecteurCss,
  getListe,
  getVisiteur,
  getReplay,
  postEffacer,
};
