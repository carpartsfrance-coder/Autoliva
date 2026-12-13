'use strict';

/* Choix du visiteur dans le bandeau cookies (public/js/consent-banner.js),
 * lu côté serveur dans le cookie `cpf_consent` :
 *   { version: 1, analytics: bool, ads: bool, timestamp }
 *
 * Deux catégories, comme le bandeau :
 *   — audience  (« Mesure d'audience ») : statistiques rattachées au visiteur
 *     (session, compte, e-mail) ;
 *   — publicité (« Publicité personnalisée ») : provenance des visites (gclid,
 *     utm, site d'origine) mémorisée pour attribuer les commandes, et envoyée
 *     à Google Ads.
 *
 * Sans cookie, ou cookie illisible / d'une autre version : AUCUN accord. La
 * première page d'un visiteur arrive toujours avant son choix. */

const NOM = 'cpf_consent';
const VERSION = 1;

function lireCookieBrut(req, nom) {
  const brut = req && req.headers && req.headers.cookie;
  if (typeof brut !== 'string' || !brut) return null;
  for (const morceau of brut.split(';')) {
    const eq = morceau.indexOf('=');
    if (eq < 0) continue;
    if (morceau.slice(0, eq).trim() !== nom) continue;
    return morceau.slice(eq + 1).trim();
  }
  return null;
}

/** { audience, publicite } — tout à false sans choix valable. */
function lire(req) {
  const aucun = { audience: false, publicite: false };
  const brut = lireCookieBrut(req, NOM);
  if (!brut) return aucun;
  try {
    const c = JSON.parse(decodeURIComponent(brut));
    if (!c || c.version !== VERSION) return aucun;
    return { audience: c.analytics === true, publicite: c.ads === true };
  } catch (_) {
    return aucun;
  }
}

function accordAudience(req) {
  return lire(req).audience;
}

function accordPublicite(req) {
  return lire(req).publicite;
}

module.exports = { lire, accordAudience, accordPublicite, NOM, VERSION };
