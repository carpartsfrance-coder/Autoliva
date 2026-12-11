'use strict';

/**
 * Politique d'indexation de la couche anglaise (/en).
 *
 * ── Pourquoi une règle à part ───────────────────────────────────────────────
 *
 * La couche allemande est entrée dans Google traduite par gpt-4o-mini, sans
 * relecture, et a compté parmi le contenu produit en masse que Google a
 * déclassé le 31/08/2026. Le plan de reprise du 14/09/2026 l'en a ressortie
 * par un noindex réversible (famille « de » de seoIndexPolicy).
 *
 * L'anglais ne refait pas le chemin dans l'autre sens. Il part FERMÉ :
 *
 *   1. EN_INDEXABLE absent : toute page /en est en noindex, follow. Les pages
 *      servent les visiteurs, les annonces et le flux Shopping ; Google les
 *      explore mais ne les indexe pas.
 *   2. EN_INDEXABLE=1 : les pages fixes (accueil, contact, catalogue) entrent
 *      dans Google, mais une fiche, une catégorie, un article ou une page
 *      légale n'y entre que si sa traduction est RELUE
 *      (localizations.en.reviewedAt, posé par un humain dans l'admin).
 *
 * Rien n'est jamais bloqué dans robots.txt : Google doit pouvoir lire le
 * noindex. Le même texte part dans la balise et dans X-Robots-Tag
 * (seoIndexPolicy.marquerNoindex).
 */

const langues = require('../config/langues');
const { marquerNoindex } = require('./seoIndexPolicy');

function estPageAnglaise(req, res) {
  if (res && res.locals && res.locals.lang === 'en') return true;
  return langues.langueDuChemin((req && req.path) || '') === 'en';
}

/**
 * Middleware monté avec la politique d'indexation : couche fermée → noindex
 * sur toute page /en. Ne fait rien si le site anglais est éteint (le préfixe
 * n'est alors pas une langue : /en répond 301 vers le français).
 */
function middleware(req, res, next) {
  if (!langues.estCalque('en')) return next();
  if (langues.langueDuChemin(req.path || '') !== 'en') return next();
  if (!langues.anglaisIndexable()) marquerNoindex(res);
  return next();
}

/**
 * À appeler par un contrôleur de contenu traduit (fiche, catégorie, article,
 * page légale) une fois le document trouvé : une traduction anglaise non
 * relue ne va jamais dans Google, couche ouverte ou non.
 */
function appliquerContenu(req, res, localisation) {
  if (!estPageAnglaise(req, res)) return;
  if (!(localisation && localisation.reviewedAt)) marquerNoindex(res);
}

/** Une traduction anglaise peut-elle être déclarée à Google (sitemap, hreflang) ? */
function contenuIndexable(localisation, env = process.env) {
  return langues.estCalque('en', env) && langues.anglaisIndexable(env)
    && !!(localisation && localisation.translatedAt && localisation.reviewedAt);
}

module.exports = { middleware, appliquerContenu, contenuIndexable };
