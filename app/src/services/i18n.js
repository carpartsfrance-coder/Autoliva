'use strict';

const fr = require('../locales/fr.json');
const en = require('../locales/en.json');
const de = require('../locales/de.json');
const brand = require('../config/brand');
const { estRobot } = require('./robots');
const langues = require('../config/langues');

const dictionaries = { fr, en, de };
const SUPPORTED_LANGS = ['fr', 'en', 'de'];
const DEFAULT_LANG = 'fr';

/**
 * Translate a key for the given language.
 * Falls back to French if key is missing in the target language.
 * Supports %param% interpolation. `%brandName%` is auto-injected from
 * the active brand config; callers can override by passing brandName in params.
 */
function t(lang, key, params) {
  const dict = dictionaries[lang] || dictionaries[DEFAULT_LANG];
  let value = dict[key] || dictionaries[DEFAULT_LANG][key] || key;
  const merged = { brandName: brand.NAME, ...(params && typeof params === 'object' ? params : {}) };
  for (const [k, v] of Object.entries(merged)) {
    value = value.replace(new RegExp(`%${k}%`, 'g'), String(v));
  }
  return value;
}

/**
 * Liste hreflang d'une page : le français, ses traductions, puis x-default.
 *
 * `alternatives` : { de: href, en: href | { href, relu } }. Chaque entrée
 * anglaise porte `horsIndex: true` tant que la couche anglaise est fermée
 * (EN_INDEXABLE) ou que la page n'est pas relue : head.ejs ne la déclare pas à
 * Google — déclarer une alternative en noindex est une erreur hreflang — mais
 * le sélecteur de langue et la bannière de suggestion s'en servent.
 */
function listeHreflang(frHref, alternatives = {}, env = process.env) {
  const tags = [{ lang: 'fr', href: frHref }];
  for (const code of langues.CALQUES) {
    const alt = alternatives[code];
    if (!alt || !langues.langueActive(code, env)) continue;
    const href = typeof alt === 'string' ? alt : alt.href;
    if (!href) continue;
    const tag = { lang: code, href };
    if (code === 'en') {
      tag.hreflang = langues.LANGUES.en.hreflang;
      const relu = typeof alt === 'object' && alt.relu === true;
      if (!langues.anglaisIndexable(env) || !relu) tag.horsIndex = true;
    }
    tags.push(tag);
  }
  tags.push({ lang: 'x-default', href: frHref });
  return tags;
}

/**
 * Build hreflang URLs for a given page path (without language prefix).
 *
 * Sans alternative : `fr` + `x-default` vers la même URL (convention d'une
 * page qui n'existe qu'en français). Avec `deHref` / `enHref` : la liste
 * complète, voir listeHreflang (l'anglais n'est déclaré à Google qu'ouvert et
 * relu).
 *
 * @param {string} baseUrl - e.g. "https://autoliva.com"
 * @param {string} pathWithoutLang - e.g. "/produits" or "/product/slug/"
 * @returns {{ hreflangFr: string, hreflangDefault: string }}
 */
function buildHreflangSet(baseUrl, pathWithoutLang, options) {
  const base = baseUrl || '';
  /* Jamais de paramètres dans un hreflang (suivi Ads, page 2…) : seul le
     chemin désigne la version d'une page. */
  const path = String(pathWithoutLang || '/').split('?')[0].split('#')[0] || '/';
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const frHref = `${base}${normalizedPath}`;

  /* Alternatives traduites : OPT-IN, jamais déduites du chemin. La plupart des
     pages FR n'ont pas d'équivalent traduit (elles font un 301 vers le FR) —
     déclarer un `hreflang` pour elles enverrait Google sur une redirection.
     Seuls les gabarits réellement traduits passent `deHref` / `enHref`. */
  const alternatives = {};
  if (options && typeof options.deHref === 'string' && options.deHref) alternatives.de = options.deHref;
  if (options && options.enHref) alternatives.en = options.enHref;
  if (Object.keys(alternatives).length) {
    /* head.ejs sert `hreflangTags` OU le couple fr/x-default, jamais les deux :
       on renvoie donc la liste complète et rien d'autre. */
    return { hreflangTags: listeHreflang(frHref, alternatives) };
  }

  return {
    hreflangFr: frHref,
    hreflangDefault: frHref,
  };
}

/** Langue mémorisée du tunnel : une langue calque connue, sinon le français. */
function langueTunnel(req) {
  const pref = req && req.session ? req.session.preferredLang : '';
  return langues.estCalque(pref) ? pref : 'fr';
}

/**
 * Bascule la locale de rendu pour le TUNNEL d'achat (panier/checkout), qui vit
 * sur des URLs FR mais doit s'afficher dans la langue de navigation mémorisée
 * (req.session.preferredLang). Rebinde res.locals.lang + res.locals.t et
 * renvoie la langue effective ('fr', 'de' ou 'en').
 */
function applyCheckoutLocale(req, res) {
  const lang = langueTunnel(req);
  res.locals.lang = lang;
  res.locals.t = (key, params) => t(lang, key, params);
  return lang;
}

/**
 * Cible d'une redirection depuis une URL /de vers la page FRANÇAISE (page pas
 * encore traduite, catchall /de).
 *
 * Le 301 nu coûtait la LANGUE : le GET de la page française d'arrivée remettait
 * `preferredLang = 'fr'` (middlewares/i18n.js), et le panier, le paiement,
 * Order.lang puis les e-mails d'un acheteur allemand repassaient en français —
 * pour avoir cliqué sur la loupe du menu ou ouvert les AGB avant de commander.
 * On garde donc la langue dans la cible ; ?lang=de est déjà compris par le
 * middleware.
 *
 * Jamais pour un ROBOT : Googlebot doit voir l'URL française nue, sans
 * paramètre à explorer ni à indexer.
 */
function redirectionFrGardantLaLangue(req, chemin) {
  const cible = String(chemin || '/');
  if (estRobot(req && req.headers ? req.headers['user-agent'] : '')) return cible;
  /* La langue de la page QUITTÉE : un 301 depuis /en garde l'anglais. */
  const lang = (req && langues.estCalque(req.lang)) ? req.lang
    : (langues.langueDuChemin(req && (req.originalUrl || req.path)) || 'de');
  return cible + (cible.includes('?') ? '&' : '?') + 'lang=' + lang;
}

module.exports = { t, buildHreflangSet, listeHreflang, SUPPORTED_LANGS, DEFAULT_LANG, applyCheckoutLocale, langueTunnel, redirectionFrGardantLaLangue };
