const mongoose = require('mongoose');

const BlogPost = require('../models/BlogPost');
const Category = require('../models/Category');
const Product = require('../models/Product');
const VehicleMake = require('../models/VehicleMake');
const demoProducts = require('../demoProducts');
const { buildProductPublicPath, slugify, getPublicBaseUrlFromReq } = require('../services/productPublic');
const { buildCategoryPublicPath } = require('../services/categoryPublic');
const { buildHreflangSet } = require('../services/i18n');
const productI18n = require('../services/productI18n');
const blogI18n = require('../services/blogI18n');
const langues = require('../config/langues');
const siteSettingsService = require('../services/siteSettings');
const { publicBlogFilter } = require('../services/seoIndexPolicy');
const brand = require('../config/brand');
const { organisationSchema, idOrganisation } = require('../services/organisationSchema');

function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function stripHtml(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/<[^>]*>/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function truncateText(value, max) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return '';
  if (!Number.isFinite(max) || max <= 0) return input;
  if (input.length <= max) return input;
  return `${input.slice(0, Math.max(0, max - 1)).trim()}…`;
}

function normalizeMetaText(value) {
  return getTrimmedString(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function estimateReadingTimeMinutes(text) {
  const plain = stripHtml(text);
  if (!plain) return 0;
  const words = plain.split(/\s+/).filter(Boolean).length;
  const minutes = words / 190;
  const floored = Math.max(1, Math.round(minutes));
  return Math.min(120, floored);
}

/* Le bloc blog de l'accueil sortait des articles FRANÇAIS sur /de : titres,
   catégorie, date et « min de lecture », tous en français, sous un hero
   allemand. On sert désormais les articles traduits, avec leurs libellés. */
const BLOG_CATEGORIES_DE = require('../locales/blogCategoriesDe.json');

function formatDateLang(value, lang) {
  try {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat(require('../config/langues').localeIntl(lang), {
      year: 'numeric', month: 'short', day: '2-digit',
    }).format(d);
  } catch (e) { return ''; }
}

function formatDateFR(value) {
  try {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('fr-FR', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
    }).format(d);
  } catch (e) {
    return '';
  }
}

function sortAlpha(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'fr', { sensitivity: 'base' });
}

function getInitials(value, max = 2) {
  const input = getTrimmedString(value);
  if (!input) return 'CP';

  const words = input
    .replace(/\s*>\s*/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  if (!words.length) return input.slice(0, max).toUpperCase();

  return words
    .slice(0, max)
    .map((word) => word[0])
    .join('')
    .toUpperCase();
}

function formatCategoryLabel(name) {
  return getTrimmedString(name).replace(/\s*>\s*/g, ' • ');
}

function buildHomeCategoriesFromDocs(rows, lang) {
  const isDe = langues.estCalque(lang);
  return (Array.isArray(rows) ? rows : [])
    .filter(Boolean)
    .map((row) => {
      const deLoc = isDe && row && row.localizations && row.localizations[lang];
      const useDe = Boolean(deLoc && deLoc.translatedAt);
      const name = getTrimmedString(useDe && deLoc.name ? deLoc.name : (row && row.name));
      const slug = getTrimmedString(row && row.slug);
      if (!name) return null;

      const deSlug = (useDe && deLoc.slug && deLoc.slug.trim()) ? deLoc.slug.trim() : slug;
      return {
        label: formatCategoryLabel(name),
        initials: getInitials(name),
        publicPath: useDe
          ? `${langues.prefixe(lang)}/categorie/${encodeURIComponent(deSlug)}`
          : buildCategoryPublicPath({ slug: slug || slugify(name) }),
      };
    })
    .filter(Boolean)
    .slice(0, 6);
}

function buildHomeCategoriesFromDemo(products) {
  const seen = new Set();
  const list = [];

  for (const product of Array.isArray(products) ? products : []) {
    const name = getTrimmedString(product && product.category);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    list.push({ name, slug: slugify(name) });
  }

  list.sort((a, b) => sortAlpha(a.name, b.name));
  return buildHomeCategoriesFromDocs(list);
}

function buildHomeVehicleMakesFromNames(names) {
  return (Array.isArray(names) ? names : [])
    .map((value) => getTrimmedString(value))
    .filter(Boolean)
    .sort(sortAlpha)
    .slice(0, 12)
    .map((name) => ({
      name,
      initials: getInitials(name),
      queryValue: name,
    }));
}

function buildHomeVehicleMakesFromProducts(products) {
  const names = new Set();

  for (const product of Array.isArray(products) ? products : []) {
    const compatList = Array.isArray(product && product.compatibility) ? product.compatibility : [];
    for (const compat of compatList) {
      const make = getTrimmedString(compat && compat.make);
      if (make) names.add(make);
    }
  }

  return buildHomeVehicleMakesFromNames(Array.from(names));
}

async function getHome(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const baseUrl = getPublicBaseUrlFromReq(req);

    let featuredProducts = [];
    let homeCategories = [];
    let homeVehicleMakes = [];
    if (dbConnected) {
      const [featuredFromSettings, recentProducts, featuredCategoryDocs, vehicleMakeDocs] = await Promise.all([
        siteSettingsService.getFeaturedProductsForDisplay(),
        Product.find({})
          .sort({ updatedAt: -1 })
          .limit(8)
          .lean(),
        Category.find({ isActive: true, isHomeFeatured: true })
          .sort({ sortOrder: 1, name: 1 })
          .select('_id name slug localizations')
          .limit(6)
          .lean(),
        VehicleMake.find({})
          .sort({ name: 1 })
          .select('_id name')
          .limit(12)
          .lean(),
      ]);

      featuredProducts = Array.isArray(featuredFromSettings) && featuredFromSettings.length
        ? featuredFromSettings
        : recentProducts;
      homeCategories = buildHomeCategoriesFromDocs(featuredCategoryDocs, req.lang);
      homeVehicleMakes = buildHomeVehicleMakesFromNames((vehicleMakeDocs || []).map((row) => row && row.name));

      if (!homeCategories.length) {
        const fallbackCategoryDocs = await Category.find({ isActive: true })
          .sort({ sortOrder: 1, name: 1 })
          .select('_id name slug localizations')
          .limit(6)
          .lean();

        homeCategories = buildHomeCategoriesFromDocs(fallbackCategoryDocs, req.lang);
      }

      if (!homeCategories.length) {
        homeCategories = buildHomeCategoriesFromDemo(recentProducts);
      }

      if (!homeVehicleMakes.length) {
        const rows = await Product.aggregate([
          { $unwind: '$compatibility' },
          {
            $project: {
              make: {
                $trim: {
                  input: { $ifNull: ['$compatibility.make', ''] },
                },
              },
            },
          },
          { $match: { make: { $ne: '' } } },
          { $group: { _id: '$make', total: { $sum: 1 } } },
          { $sort: { total: -1, _id: 1 } },
          { $limit: 12 },
        ]);

        homeVehicleMakes = buildHomeVehicleMakesFromNames((rows || []).map((row) => row && row._id));
      }

      if (!homeVehicleMakes.length) {
        homeVehicleMakes = buildHomeVehicleMakesFromProducts(recentProducts);
      }
    } else {
      featuredProducts = Array.isArray(demoProducts) ? demoProducts.slice(0, 8) : [];
      homeCategories = buildHomeCategoriesFromDemo(featuredProducts);
      homeVehicleMakes = buildHomeVehicleMakesFromProducts(featuredProducts);
    }

    const isDeHome = productI18n.isSupportedLang(req.lang);
    const featuredProductsView = (featuredProducts || []).map((p) => {
      if (isDeHome) {
        const lp = productI18n.localizeProduct(p, req.lang);
        lp.publicPath = `${langues.prefixe(req.lang)}/produits/${encodeURIComponent(productI18n.localizedSlug(p, req.lang))}-${p._id}`;
        return lp;
      }
      return { ...p, publicPath: buildProductPublicPath(p) };
    });

    let homeBlogPosts = [];
    if (dbConnected) {
      const isDeHome = langues.estCalque(req.lang);
      /* En allemand on ne propose QUE des articles traduits : un lien vers un
         article français depuis la home DE renvoyait le visiteur en français.
         Même règle en anglais. */
      const blogLangFilter = blogI18n.blogLangFilter(req.lang);
      /* Politique d'indexation (plan SEO A5.5) : un article épinglé qui sort de
         Google (2 des 3 épinglés aujourd'hui) ou répond 410 quitte le bloc, et
         le complément ci-dessous le remplace par un article gardé. */
      const filtreLangue = { lang: isDeHome ? req.lang : 'fr' };
      const pinned = await BlogPost.find(publicBlogFilter({ isPublished: true, isHomeFeatured: true, ...blogLangFilter }, filtreLangue))
        .sort({ publishedAt: -1, createdAt: -1 })
        .limit(3)
        .lean();

      const pinnedSlugs = new Set((pinned || []).map((p) => String(p && p.slug ? p.slug : '')).filter(Boolean));

      const fill = pinnedSlugs.size < 3
        ? await BlogPost.find(publicBlogFilter({
            isPublished: true,
            ...blogLangFilter,
            ...(pinnedSlugs.size ? { slug: { $nin: Array.from(pinnedSlugs) } } : {}),
          }, filtreLangue))
            .sort({ publishedAt: -1, createdAt: -1 })
            .limit(Math.max(0, 3 - pinnedSlugs.size))
            .lean()
        : [];

      const combined = ([]
        .concat(pinned || [])
        .concat(fill || []))
        .slice(0, 3);

      homeBlogPosts = combined.map((d) => {
        const deLoc = (isDeHome && d && d.localizations && d.localizations[req.lang]) || {};
        const contentHtml = getTrimmedString(isDeHome ? (deLoc.contentHtml || d.contentHtml) : (d && d.contentHtml));
        const publishedAt = d && d.publishedAt ? d.publishedAt : d && d.createdAt ? d.createdAt : null;
        const minutes = Number.isFinite(d && d.readingTimeMinutes) && d.readingTimeMinutes > 0
          ? d.readingTimeMinutes
          : estimateReadingTimeMinutes(contentHtml);

        const excerpt = getTrimmedString(isDeHome ? (deLoc.excerpt || d.excerpt) : (d && d.excerpt))
          || truncateText(stripHtml(contentHtml), 140);

        const catSlug = d && d.category && d.category.slug ? String(d.category.slug).trim().toLowerCase() : '';
        const libelleTraduit = isDeHome ? blogI18n.blogCategoryLabel(d && d.category, req.lang) : '';
        const categoryLabel = (isDeHome && libelleTraduit && libelleTraduit !== catSlug)
          ? libelleTraduit
          : (d && d.category && d.category.label
            ? getTrimmedString(d.category.label)
            : (catSlug ? getTrimmedString(d.category.slug) : 'Blog'));

        const slug = getTrimmedString(d && d.slug);
        return {
          slug,
          title: getTrimmedString(isDeHome ? (deLoc.title || d.title) : (d && d.title)),
          excerpt,
          imageUrl: getTrimmedString(d && d.coverImageUrl),
          categoryLabel,
          dateLabel: formatDateLang(publishedAt, req.lang),
          readTimeLabel: req.lang === 'de' ? `${minutes} Min. Lesezeit` : (req.lang === 'en' ? `${minutes} min read` : `${minutes} min de lecture`),
          url: blogI18n.blogUrl(slug, req.lang),
        };
      });
    }

    const siteSettings = res && res.locals && res.locals.siteSettings ? res.locals.siteSettings : null;
    const langPrefix = langues.prefixe(req.lang);
    const pathWithoutLang = res.locals.currentPathWithoutLang || req.path;
    /* L'accueil existe vraiment en allemand (/de) : on le déclare des deux
       côtés, sinon la home DE n'est jamais rattachée à la home FR. */
    const hreflang = buildHreflangSet(baseUrl, pathWithoutLang, {
      deHref: baseUrl ? `${baseUrl}/de` : '/de',
      /* Page fixe, écrite à la main : déclarée dès que la couche est ouverte. */
      enHref: { href: baseUrl ? `${baseUrl}/en` : '/en', relu: true },
    });
    const canonicalUrl = baseUrl ? `${baseUrl}${langPrefix}/` : `${langPrefix}/`;
    const title = req.lang === 'de'
      ? `Aufbereitete, gebrauchte und geprüfte Autoteile | ${brand.NAME}`
      : (req.lang === 'en'
        ? `Reconditioned & used gearboxes, engines and car parts | ${brand.NAME}`
        : `Pièces auto reconditionnées, d’occasion et testées | ${brand.NAME}`);
    const { sanitizeBrandLeak } = require('../services/brandSanitizer');
    const aboutText = sanitizeBrandLeak(getTrimmedString(siteSettings && siteSettings.aboutText));
    // aboutText (DB) est en français → on l'ignore en DE pour ne pas polluer la
    // meta description allemande.
    const metaFallback = req.lang === 'de'
      ? `${brand.NAME} bietet aufbereitete, gebrauchte und geprüfte Autoteile – mit schnellem Angebot, Expressversand und fachkundiger Beratung.`
      : (req.lang === 'en'
        ? `${brand.NAME} supplies reconditioned, used and bench-tested gearboxes, engines and car parts, with fast quotes, tracked delivery to the UK and expert support.`
        : `${brand.NAME} propose des pièces auto reconditionnées, d'occasion et testées, avec devis rapide, livraison express et accompagnement expert.`);
    const metaDescription = truncateText(
      normalizeMetaText(req.lang !== 'fr' ? metaFallback : (aboutText || metaFallback)),
      160
    );
    const ogTitle = title;
    const ogDescription = metaDescription;
    const ogUrl = canonicalUrl;
    const ogImage = baseUrl ? `${baseUrl}/images/hero-home.jpg` : '/images/hero-home.jpg';
    const sameAs = [
      getTrimmedString(siteSettings && siteSettings.facebookUrl),
      getTrimmedString(siteSettings && siteSettings.instagramUrl),
      getTrimmedString(siteSettings && siteSettings.youtubeUrl),
    ].filter(Boolean);

    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        /* Identité complète et politique de retour réelle, une seule entité
           (services/organisationSchema.js) : l'ancien bloc n'avait que le nom,
           l'URL et le favicon en guise de logo. */
        organisationSchema(baseUrl, { sameAs }),
        {
          '@type': 'WebSite',
          name: brand.NAME,
          url: canonicalUrl,
          publisher: { '@id': idOrganisation(baseUrl) },
          inLanguage: req.lang === 'en' ? 'en' : 'fr-FR',
          description: metaDescription,
          /* Sitelinks Search Box : permet à Google d'afficher un champ de recherche
             intégré dans les résultats organiques (rich result). Pointe vers le
             catalogue avec la query précise dans `q`. */
          potentialAction: {
            '@type': 'SearchAction',
            target: {
              '@type': 'EntryPoint',
              urlTemplate: `${baseUrl || ''}/produits?q={search_term_string}`,
            },
            'query-input': 'required name=search_term_string',
          },
        },
      ],
    })
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');

    // Hero slides : DB d'abord, fallback sur les defaults brand-aware
    const heroSlides = await siteSettingsService.getHeroSlidesForDisplay(req.lang);

    return res.render('home', {
      title,
      metaDescription,
      canonicalUrl,
      ...hreflang,
      ogTitle,
      ogDescription,
      ogUrl,
      ogImage,
      ogSiteName: brand.NAME,
      ogType: 'website',
      jsonLd,
      dbConnected,
      featuredProducts: featuredProductsView,
      homeCategories,
      homeVehicleMakes,
      homeBlogPosts,
      heroSlides,
    });
  } catch (err) {
    return next(err);
  }
}

async function redirectLegacyBlogSlug(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return next();

    const slug = typeof req.params.slug === 'string' ? req.params.slug.trim() : '';
    if (!slug) return next();

    const reserved = new Set([
      'produits',
      'categorie',
      'blog',
      'rechercher',
      'panier',
      'commande',
      'compte',
      'admin',
      'legal',
      'sitemap.xml',
      'robots.txt',
      'favicon.ico',
    ]);
    if (reserved.has(slug)) return next();

    /* Un article en 410 ne reçoit pas de redirection depuis son ancienne adresse. */
    const exists = await BlogPost.findOne(publicBlogFilter({ slug, isPublished: true }, { page: true }))
      .select('_id slug')
      .lean();

    if (!exists) return next();

    return res.redirect(301, `/blog/${encodeURIComponent(slug)}`);
  } catch (err) {
    return next();
  }
}

module.exports = {
  getHome,
  redirectLegacyBlogSlug,
};
