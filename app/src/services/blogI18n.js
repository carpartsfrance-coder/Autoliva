'use strict';

/**
 * Localisation des CARTES d'articles de blog (accueil, fiche produit, page
 * catégorie). Les pages blog elles-mêmes ont leur contrôleur dédié
 * (blogDeController) ; ce module sert les blocs qui citent des articles
 * ailleurs sur le site.
 *
 * Trois choses se corrigent ici, qui étaient fausses sur toutes les pages
 * allemandes :
 *   1. les articles proposés n'étaient pas filtrés sur la traduction — un
 *      visiteur allemand cliquait et atterrissait sur un article français ;
 *   2. titre, extrait et catégorie restaient en français ;
 *   3. le lien pointait vers /blog/… au lieu de /de/blog/….
 */

const langues = require('../config/langues');

const CATEGORIES = {
  de: require('../locales/blogCategoriesDe.json'),
  en: require('../locales/blogCategoriesEn.json'),
};

/** Langue traduite servie (calque ouvert), sinon null : le français. */
function calque(lang) {
  return langues.estCalque(lang) ? lang : null;
}

/** Restreint une requête BlogPost aux articles réellement traduits. */
function blogLangFilter(lang) {
  const l = calque(lang);
  return l ? { [`localizations.${l}.translatedAt`]: { $ne: null } } : {};
}

/** Libellé de catégorie, par SLUG : les libellés en base ont des variantes
 *  d'encodage (« Différentiel », « Differentiel », « DiffÃ©rentiel »). */
function blogCategoryLabel(category, lang) {
  if (!category) return '';
  const slug = String(category.slug || '').trim().toLowerCase();
  const l = calque(lang);
  if (l && CATEGORIES[l] && CATEGORIES[l][slug]) return CATEGORIES[l][slug];
  return String(category.label || slug || '');
}

/** Champs rédactionnels d'un article dans la langue demandée. */
function blogFields(doc, lang) {
  const l = calque(lang);
  const loc = (l && doc && doc.localizations && doc.localizations[l]) || {};
  return {
    title: loc.title || (doc && doc.title) || '',
    excerpt: loc.excerpt || (doc && doc.excerpt) || '',
    contentHtml: loc.contentHtml || (doc && doc.contentHtml) || '',
  };
}

/** URL publique de l'article dans la langue demandée. */
function blogUrl(slug, lang) {
  return `${langues.prefixe(calque(lang) || 'fr')}/blog/${encodeURIComponent(String(slug || ''))}`;
}

/** Projection Mongo à ajouter pour disposer des champs traduits (toutes langues). */
const DE_PROJECTION = langues.CALQUES
  .map((l) => `localizations.${l}.title localizations.${l}.excerpt localizations.${l}.contentHtml localizations.${l}.translatedAt`)
  .join(' ');

module.exports = { blogLangFilter, blogCategoryLabel, blogFields, blogUrl, DE_PROJECTION };
