'use strict';

/* Langues du site : un seul endroit qui les connaît.
 *
 * ── Pourquoi ce fichier ─────────────────────────────────────────────────────
 *
 * L'allemand a été ajouté en écrivant `=== 'de'` partout où une langue
 * étrangère changeait quelque chose : préfixe d'URL, langue mémorisée du
 * tunnel, locale Mollie, Order.lang, e-mails. Une soixantaine de fichiers. Une
 * troisième langue par le même chemin aurait doublé chaque test, et le premier
 * oubli aurait fait basculer une commande anglaise en français au paiement.
 *
 * Le français reste la langue SOURCE : URL sans préfixe, contenu canonique en
 * base. Les autres langues sont des CALQUES servis sous un préfixe (/de, /en),
 * qui superposent localizations.<lang> au contenu français.
 *
 * ── L'anglais et Google ─────────────────────────────────────────────────────
 *
 * La couche allemande, traduite à la machine sans relecture, a fait partie
 * du contenu produit en masse que Google a déclassé le 31/08/2026 (plan de
 * reprise SEO du 14/09/2026). L'anglais part donc FERMÉ : toute la couche /en
 * est en noindex tant que la variable Render EN_INDEXABLE ne vaut pas « 1 »,
 * et même alors seul un contenu RELU (localizations.en.reviewedAt) est
 * indexable. Voir services/politiqueAnglais.js.
 */

const LANGUES = {
  fr: { code: 'fr', prefixe: '', mollie: 'fr_FR', intl: 'fr-FR', og: 'fr_FR', hreflang: 'fr', libelle: 'Français', court: 'FR' },
  de: { code: 'de', prefixe: '/de', mollie: 'de_DE', intl: 'de-DE', og: 'de_DE', hreflang: 'de', libelle: 'Deutsch', court: 'DE' },
  /* Anglais BRITANNIQUE : gearbox, basket, postcode. Le marché visé est le
     Royaume-Uni et l'Irlande ; un vocabulaire américain (transmission, cart)
     ferait deux noms pour la même gamme, l'erreur déjà payée en allemand. */
  en: { code: 'en', prefixe: '/en', mollie: 'en_GB', intl: 'en-GB', og: 'en_GB', hreflang: 'en-GB', libelle: 'English', court: 'EN' },
};

const LANGUE_SOURCE = 'fr';
const CODES = Object.keys(LANGUES);
/** Langues servies en calque sous un préfixe, dans l'ordre du sélecteur. */
const CALQUES = CODES.filter((c) => c !== LANGUE_SOURCE);

/**
 * Une langue calque est-elle OUVERTE ? L'allemand l'est toujours. L'anglais
 * seulement avec SITE_ANGLAIS=1 dans Render : sans elle, /en garde son ancien
 * 301 vers le français (app.js) et rien d'anglais n'existe — ni préfixe, ni
 * langue de tunnel, ni e-mails. Le code peut donc partir en production
 * éteint, et s'allumer sans redéploiement de code.
 */
function langueActive(lang, env = process.env) {
  if (lang === LANGUE_SOURCE || lang === 'de') return true;
  if (lang === 'en') return String((env && env.SITE_ANGLAIS) || '').trim() === '1';
  return false;
}

/** Langue calque ouverte (préfixe, tunnel, e-mails). */
function estCalque(lang, env = process.env) {
  return CALQUES.indexOf(lang) >= 0 && langueActive(lang, env);
}

/** Code connu, sinon le français. */
function langueValide(lang, env = process.env) {
  const l = String(lang || '').trim().toLowerCase();
  return LANGUES[l] && langueActive(l, env) ? l : LANGUE_SOURCE;
}

/** Langue portée par le préfixe d'un chemin (« /en/produits/x » → 'en'), sinon null. */
function langueDuChemin(chemin, env = process.env) {
  const p = String(chemin || '').split('?')[0].toLowerCase();
  for (const c of CALQUES) {
    if (!langueActive(c, env)) continue;
    const pre = LANGUES[c].prefixe;
    if (p === pre || p.startsWith(pre + '/')) return c;
  }
  return null;
}

/** Retire le préfixe de langue d'un chemin (« /en/produits/x » → « /produits/x »). */
function cheminSansLangue(chemin, env = process.env) {
  const brut = String(chemin || '/');
  const lang = langueDuChemin(brut, env);
  if (!lang) return brut || '/';
  const sans = brut.slice(LANGUES[lang].prefixe.length);
  return sans && sans.startsWith('/') ? sans : '/' + (sans || '');
}

/** Préfixe d'URL d'une langue ('' pour le français). */
function prefixe(lang) {
  return (LANGUES[lang] || LANGUES[LANGUE_SOURCE]).prefixe;
}

/** Locale Mollie de la page de paiement. */
function localeMollie(lang) {
  return (LANGUES[lang] || LANGUES[LANGUE_SOURCE]).mollie;
}

/** Locale Intl des dates et nombres (« 11 December 2026 »). */
function localeIntl(lang) {
  return (LANGUES[lang] || LANGUES[LANGUE_SOURCE]).intl;
}

/** Locale Open Graph (og:locale). */
function localeOg(lang) {
  return (LANGUES[lang] || LANGUES[LANGUE_SOURCE]).og;
}

/**
 * La couche anglaise peut-elle entrer dans Google ? Fermée par défaut :
 * il faut EN_INDEXABLE=1 dans Render, posé à la main après relecture.
 */
function anglaisIndexable(env = process.env) {
  return String((env && env.EN_INDEXABLE) || '').trim() === '1';
}

module.exports = {
  LANGUES,
  LANGUE_SOURCE,
  CODES,
  CALQUES,
  langueActive,
  estCalque,
  langueValide,
  langueDuChemin,
  cheminSansLangue,
  prefixe,
  localeMollie,
  localeIntl,
  localeOg,
  anglaisIndexable,
};
