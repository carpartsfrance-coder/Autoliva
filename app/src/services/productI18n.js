'use strict';
/* Localisation des fiches produit (DE d'abord). Fonctions PURES — sans DB ni
 * Express — pour rester testables et réutilisables par la route /de/produits
 * ET le sitemap DE.
 *
 * Principe : l'allemand est un CALQUE sur la fiche FR. On ne sert la version
 * traduite que si `translatedAt` est posé ; sinon la route fait un 301 vers la
 * fiche FR (jamais de page à moitié traduite indexée). Si un champ donné n'est
 * pas traduit, on garde le FR pour CE champ → jamais de trou. */

const langues = require('../config/langues');

/* Langues servies en calque. Vérifiée à l'appel (estCalque) : l'anglais n'existe
   qu'avec SITE_ANGLAIS=1. */
const SUPPORTED_LANGS = langues.CALQUES;

/* Vocabulaire des OPTIONS produit (« Clonage », « Avec programmation »…).
 *
 * Les options ne sont pas dans `localizations` et ne peuvent pas y être : ce
 * sont des objets imbriqués avec leurs choix et leurs prix, et une copie
 * allemande parallèle dérive au premier choix ajouté — on afficherait le prix
 * d'un choix sous le libellé d'un autre. La table indexe par TEXTE : elle ne
 * peut pas se désaligner, et elle couvre gratuitement toute option future qui
 * réemploie le même vocabulaire. Les références (« 927769D », « 0B5 ») n'y
 * figurent pas et traversent intactes. */
const OPTIONS_DE = require('../locales/optionsDe.json');
/* Anglais britannique : même clé française, table relue et versionnée. Pas
   de vocabulaire appris en base pour l'anglais : un libellé inconnu reste
   en français plutôt que d'être traduit à la volée sans relecture. */
const OPTIONS_EN = require('../locales/optionsEn.json');
/* Complément appris en base pour les libellés apparus APRÈS la construction du
   fichier : celui-ci ne peut pas connaître un texte qui n'existe pas encore, et
   une instance en production ne peut pas écrire dans le dépôt. Le fichier reste
   prioritaire — il est relu et versionné. */
const vocabulaireAppris = require('./vocabulaireDe');

/* Tableau des véhicules compatibles (30/11/2026). Les codes, références et
   années ne se traduisent pas, mais la colonne « motorisation » est du texte
   libre écrit en français (« 2.0 TDI 143 ch, traction avant, codes boîte… »)
   et le nom de modèle porte la gamme à la française (« Série 3 », « Classe A »,
   « Berline »). Table au TEXTE EXACT, relue à la main, puis quelques règles
   sûres : elles ne touchent que des mots qui n'ont qu'une traduction. */
const COMPAT_DE = require('../locales/compatDe.json');

function traduireMoteur(texte) {
  if (typeof texte !== 'string' || !texte.trim()) return texte;
  const cle = texte.trim();
  if (COMPAT_DE.moteurs[cle]) return COMPAT_DE.moteurs[cle];
  /* « 136 ch », « 136/140 ch » : l'unité allemande est PS. */
  return texte.replace(/\b(\d{2,3}(?:\s*\/\s*\d{2,3})?)\s*ch\b/g, '$1 PS');
}

function traduireModele(texte) {
  if (typeof texte !== 'string' || !texte.trim()) return texte;
  const cle = texte.trim();
  if (COMPAT_DE.modeles[cle]) return COMPAT_DE.modeles[cle];
  return texte
    .replace(/(^|\s)Série (\d)(?=\s|$)/g, '$1$2er')
    .replace(/(^|\s)Classe ([A-Z]{1,3})(?=\s|$)/g, '$1$2-Klasse')
    .replace(/(^|[\s/(])Berline(?=[\s/),]|$)/g, '$1Limousine');
}

function traduireCompatibilite(compatibilite) {
  if (!Array.isArray(compatibilite) || !compatibilite.length) return compatibilite;
  return compatibilite.map((c) => {
    if (!c || typeof c !== 'object') return c;
    const base = typeof c.toObject === 'function' ? c.toObject() : c;
    return { ...base, model: traduireModele(base.model), engine: traduireMoteur(base.engine) };
  });
}

function traduireOptions(options, lang) {
  if ((lang !== 'de' && lang !== 'en') || !Array.isArray(options) || !options.length) return options;
  const tr = (v) => {
    if (typeof v !== 'string') return v;
    const cle = v.trim();
    if (lang === 'en') return OPTIONS_EN[cle] || v;
    return OPTIONS_DE[cle] || vocabulaireAppris.traduire(cle) || v;
  };
  return options.map((o) => {
    if (!o || typeof o !== 'object') return o;
    const copie = { ...o, label: tr(o.label), placeholder: tr(o.placeholder), helpText: tr(o.helpText) };
    if (Array.isArray(o.choices)) {
      /* `key`, les prix et `triggersCloning` ne bougent pas : seul l'affichage
         change, la sélection reste celle du panier et du back-office. */
      copie.choices = o.choices.map((c) => (c && typeof c === 'object' ? { ...c, label: tr(c.label) } : c));
    }
    return copie;
  });
}

function isSupportedLang(lang) {
  return langues.estCalque(lang);
}

function getLoc(product, lang) {
  return (product && product.localizations && product.localizations[lang]) ? product.localizations[lang] : null;
}

const nonEmptyStr = (v) => typeof v === 'string' && v.trim() !== '';
const nonEmptyArr = (v) => Array.isArray(v) && v.length > 0;

/** Une traduction n'est "servable" que si translatedAt est posé. */
function isTranslated(product, lang) {
  const loc = getLoc(product, lang);
  return Boolean(loc && loc.translatedAt);
}

/** Slug à utiliser sous /<lang>/produits/… : slug localisé sinon slug FR. */
function localizedSlug(product, lang) {
  const loc = getLoc(product, lang);
  if (loc && nonEmptyStr(loc.slug)) return loc.slug.trim();
  return (product && product.slug) ? product.slug : '';
}

/**
 * Renvoie une COPIE de la fiche avec les champs rédactionnels traduits
 * superposés (NE MUTE PAS l'original). Seuls les champs traduits non vides
 * remplacent le FR. Les codes / références / prix restent ceux de la fiche FR
 * (jamais traduits) ; du tableau de compatibilité, seuls le texte libre de la
 * motorisation et la gamme du modèle passent en allemand (compatDe.json).
 */
function localizeProduct(product, lang) {
  if (!product || !isSupportedLang(lang)) return product;
  const loc = getLoc(product, lang);
  if (!loc) return product;

  const base = typeof product.toObject === 'function' ? product.toObject() : product;
  const out = { ...base };

  if (nonEmptyStr(loc.name)) out.name = loc.name;
  if (nonEmptyStr(loc.shortDescription)) out.shortDescription = loc.shortDescription;
  if (nonEmptyStr(loc.description)) out.description = loc.description;
  if (nonEmptyArr(loc.keyPoints)) out.keyPoints = loc.keyPoints;
  if (nonEmptyArr(loc.inclusions)) out.inclusions = loc.inclusions;
  if (nonEmptyArr(loc.exclusions)) out.exclusions = loc.exclusions;
  if (nonEmptyArr(loc.specs)) out.specs = loc.specs;
  if (nonEmptyArr(loc.reconditioningSteps)) out.reconditioningSteps = loc.reconditioningSteps;
  if (nonEmptyArr(loc.faqs)) out.faqs = loc.faqs;
  if (nonEmptyStr(loc.shippingDelayText)) out.shippingDelayText = loc.shippingDelayText;
  if (loc.badges && (nonEmptyStr(loc.badges.topLeft) || nonEmptyStr(loc.badges.condition) || nonEmptyArr(loc.badges.cards))) {
    out.badges = {
      ...(out.badges || {}),
      topLeft: nonEmptyStr(loc.badges.topLeft) ? loc.badges.topLeft : ((out.badges && out.badges.topLeft) || ''),
      condition: nonEmptyStr(loc.badges.condition) ? loc.badges.condition : ((out.badges && out.badges.condition) || ''),
      cards: nonEmptyArr(loc.badges.cards) ? loc.badges.cards : ((out.badges && out.badges.cards) || undefined),
    };
  }
  if (loc.seo && (nonEmptyStr(loc.seo.metaTitle) || nonEmptyStr(loc.seo.metaDescription))) {
    out.seo = {
      ...(out.seo || {}),
      metaTitle: nonEmptyStr(loc.seo.metaTitle) ? loc.seo.metaTitle : ((out.seo && out.seo.metaTitle) || ''),
      metaDescription: nonEmptyStr(loc.seo.metaDescription) ? loc.seo.metaDescription : ((out.seo && out.seo.metaDescription) || ''),
    };
  }

  /* Les options restaient en français sous un titre allemand : « CLONAGE /
     Avec programmation / Sans programmation ». */
  if (Array.isArray(base.options) && base.options.length) {
    out.options = traduireOptions(base.options, lang);
  }

  /* « 136 ch, boîte automatique » sous l'en-tête « Motorisierung ». */
  if (lang === 'de' && Array.isArray(base.compatibility) && base.compatibility.length) {
    out.compatibility = traduireCompatibilite(base.compatibility);
  }

  // Métadonnées utiles à la couche de rendu (canonical FR/DE, hreflang).
  out._lang = lang;
  out._frSlug = base.slug || '';
  out._localizedSlug = localizedSlug(product, lang);
  return out;
}

/** Chemin canonique FR d'une fiche (slug, sinon _id pour les fiches sans slug). */
function frProductPath(product) {
  const slug = (product && product.slug) ? product.slug : (product && product._id ? String(product._id) : '');
  return '/produits/' + encodeURIComponent(slug);
}

/** Chemin localisé d'une fiche (ex. /de/produits/<slug>). */
function localizedProductPath(product, lang) {
  return '/' + lang + '/produits/' + encodeURIComponent(localizedSlug(product, lang));
}

module.exports = {
  SUPPORTED_LANGS,
  isSupportedLang,
  isTranslated,
  localizeProduct,
  localizedSlug,
  frProductPath,
  localizedProductPath,
  traduireCompatibilite,
};
