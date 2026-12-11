'use strict';

/**
 * blogDeController.js
 * Sert les versions TRADUITES des articles (allemand sous /de/blog, anglais
 * sous /en/blog) depuis BlogPost.localizations.<lang>. Le nom du fichier date
 * de l'allemand seul ; la langue servie est req.lang, posée par le middleware
 * i18n d'après le préfixe d'URL.
 *
 * Stratégie : on construit un "post hybride" avec les champs DE qui surchargent
 * les champs FR à la racine, puis on rend la même vue blog/show.ejs que la FR.
 * Avantage : on hérite de toute la logique de templating sans la dupliquer.
 *
 * Un article n'est exposé en DE que s'il a `localizations.de.translatedAt` non
 * null. Sinon → 404 (pas de fallback FR pour éviter le contenu mixte SEO).
 */

const mongoose = require('mongoose');

const BlogPost = require('../models/BlogPost');
const Product = require('../models/Product');
const { buildProductPublicPath, getPublicBaseUrlFromReq } = require('../services/productPublic');
const blogProductCta = require('../services/blogProductCta');
const nettoyageArticle = require('../services/nettoyageArticle');
const signatureArticle = require('../services/signatureArticle');
const { directivesProduitHtml, slugsEncadresProduit, remplirEncadresProduit } = require('../services/blogContent');
const claimFilter = require('../services/claimFilter');
const scalapay = require('../services/scalapay');
const mediaStorage = require('../services/mediaStorage');
const { buildSeoMediaUrl } = mediaStorage;
const brand = require('../config/brand');
const datesSeo = require('../services/datesSeo');
/* Politique d'indexation (plan de reprise SEO du 14/09/2026, action A5.5) :
   les 134 articles allemands en 410 n'apparaissent dans aucune liste. La
   couche allemande entière relève de la famille « de » (noindex par le
   chemin), qui la garde en ligne : rien d'autre n'est écarté ici. */
const { publicBlogFilter, retirerLiensDisparus } = require('../services/seoIndexPolicy');

const langues = require('../config/langues');
const blogI18n = require('../services/blogI18n');
const { listeHreflang } = require('../services/i18n');
const politiqueAnglais = require('../services/politiqueAnglais');

const LANG_PREFIX = '/de';

/* Les quelques phrases que le contrôleur écrit lui-même (le reste vient de
   la vue, traduite par t()). */
const TEXTES = {
  de: {
    titreIndex: `${brand.NAME} | Auto-Expertise Blog`,
    descriptionIndex: 'Technische Ratgeber, Wartungstipps und Auto-Expertise: Diagnose, Austausch und Vergleich von Antriebsteilen für VAG, BMW, Mercedes, Porsche und mehr.',
    minutes: (n) => `${n} Min.`,
    lecture: (n) => `${n} Min. Lesezeit`,
    recent: 'aktuell',
    accueil: 'Startseite',
    ttc: 'inkl. MwSt.',
    erreur: 'Fehler',
  },
  en: {
    titreIndex: `${brand.NAME} | Gearbox, engine & drivetrain advice`,
    descriptionIndex: 'Technical guides and expert advice: diagnosing, replacing and comparing gearboxes, engines and drivetrain parts for VW Group, BMW, Mercedes, Porsche and more.',
    minutes: (n) => `${n} min read`,
    lecture: (n) => `${n} min read`,
    recent: 'latest',
    accueil: 'Home',
    ttc: 'incl. VAT',
    erreur: 'Error',
  },
};

/** Langue servie : celle du préfixe (de, en), l'allemand par défaut. */
function langueDe(req) {
  return langues.estCalque(req && req.lang) ? req.lang : 'de';
}

function locDe(doc, lang) {
  return (doc && doc.localizations && doc.localizations[lang]) || {};
}

/* Les fiches produit existent traduites : un article traduit ne doit plus
   renvoyer vers la fiche française, ni citer son titre français. */
function produitNomDe(p, lang = 'de') {
  const loc = locDe(p, lang);
  return (loc.translatedAt && loc.name) ? loc.name : ((p && p.name) || '');
}

function produitUrlDe(p, lang = 'de') {
  const loc = locDe(p, lang);
  if (!loc.translatedAt) return buildProductPublicPath(p);
  const slug = (loc.slug && String(loc.slug).trim()) || p.slug || String(p._id);
  return `${langues.prefixe(lang)}/produits/${encodeURIComponent(slug)}-${p._id}`;
}

function blogCategoryLabelDe(category, lang = 'de') {
  return blogI18n.blogCategoryLabel(category, lang);
}

/** Champs de fiche à lire pour nommer et lier un produit dans la langue. */
function champsProduitTraduit(lang) {
  return `localizations.${lang}.name localizations.${lang}.slug localizations.${lang}.translatedAt`;
}

// ── Helpers ──────────────────────────────────────────────────────────────

function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeMetaText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function stripHtml(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function escapeHtml(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(value, max) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return '';
  if (!Number.isFinite(max) || max <= 0) return input;
  if (input.length <= max) return input;
  return `${input.slice(0, Math.max(0, max - 1)).trim()}…`;
}

function formatDateDE(value, lang = 'de') {
  try {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat(langues.localeIntl(lang), { day: '2-digit', month: 'long', year: 'numeric' }).format(d);
  } catch (_) { return ''; }
}

function estimateReadingTimeMinutes(text) {
  const plain = stripHtml(text);
  if (!plain) return 1;
  const words = plain.split(/\s+/).filter(Boolean).length;
  const minutes = Math.ceil(words / 200);
  return Math.max(1, Math.min(60, minutes));
}

function resolveAbsoluteUrl(baseUrl, rawUrl) {
  const input = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!input) return '';
  if (/^https?:\/\//i.test(input)) return input;
  if (!baseUrl) return input;
  if (input.startsWith('/')) return `${baseUrl}${input}`;
  return `${baseUrl}/${input}`;
}

function toSafeJsonLd(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function isTranslated(post, lang = 'de') {
  return Boolean(locDe(post, lang).translatedAt);
}

// ── Hreflang helpers ─────────────────────────────────────────────────────

/* Alternatives d'un article : chaque langue où il est traduit. L'anglais
   n'est déclaré qu'ouvert et relu (listeHreflang). */
function buildHreflangSetForBlogPost(baseUrl, slug, post) {
  const chemin = `/blog/${encodeURIComponent(slug)}`;
  const alternatives = {};
  for (const l of langues.CALQUES) {
    const loc = locDe(post, l);
    if (post && !loc.translatedAt) continue;
    const href = `${baseUrl || ''}${langues.prefixe(l)}${chemin}`;
    alternatives[l] = l === 'en' ? { href, relu: !!loc.reviewedAt } : href;
  }
  return { hreflangTags: listeHreflang(`${baseUrl || ''}${chemin}`, alternatives) };
}

function buildHreflangSetForBlogIndex(baseUrl) {
  return {
    hreflangTags: listeHreflang(`${baseUrl || ''}/blog`, {
      de: `${baseUrl || ''}/de/blog`,
      en: { href: `${baseUrl || ''}/en/blog`, relu: true },
    }),
  };
}

// ── Réécriture des liens internes /blog/X → /de/blog/X (si X est traduit en DE) ─

async function rewriteInternalBlogLinks(html, currentSlug, lang = 'de') {
  if (!html || typeof html !== 'string') return html;

  // Trouve tous les slugs référencés dans href="/blog/<slug>" ou href="/blog/<slug>/"
  const slugs = new Set();
  const linkRe = /href="\/blog\/([a-z0-9][a-z0-9\-]*)\/?"/gi;
  let m;
  while ((m = linkRe.exec(html)) !== null) {
    slugs.add(m[1].toLowerCase());
  }
  if (slugs.size === 0) return html;

  // Vérifie en BDD lesquels sont traduits en DE
  const translated = await BlogPost.find(publicBlogFilter({
    slug: { $in: Array.from(slugs) },
    isPublished: true,
    [`localizations.${lang}.translatedAt`]: { $ne: null },
  }, { lang })).select('slug').lean();

  const translatedSet = new Set(translated.map((d) => String(d.slug || '').toLowerCase()));
  if (translatedSet.size === 0) return html;

  // Réécrit href="/blog/<slug>" → href="/de/blog/<slug>" UNIQUEMENT si traduit.
  // On préserve les non-traduits en /blog/ pour ne pas générer de 404 chaînés.
  return html.replace(/href="\/blog\/([a-z0-9][a-z0-9\-]*)(\/)?"/gi, (full, slug, trailing) => {
    const lower = slug.toLowerCase();
    if (translatedSet.has(lower)) {
      return `href="${langues.prefixe(lang)}/blog/${slug}${trailing || ''}"`;
    }
    return full;
  });
}

// ── CTA produit allemand inline (remplace le placeholder dans contentHtml) ──

function buildGermanProductCta(product, lang = 'de') {
  /* Même encadré que le français, même règle : il ne dit que ce que dit la
     fiche (état traduit, garantie saisie, délai traduit) — plan SEO A11.
     Il promettait « 2 Jahre Garantie » et « 24 Monate » sur toute pièce. */
  return blogProductCta.construireCta(product, {
    lang,
    url: produitUrlDe(product, lang),
    nom: produitNomDe(product, lang),
  });
}

// ── Index DE — liste des articles traduits (avec pagination) ────────────────

async function getBlogIndexDe(req, res) {
  const L = langueDe(req);
  const T = TEXTES[L] || TEXTES.de;
  const P = langues.prefixe(L);
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const baseUrl = getPublicBaseUrlFromReq(req);

    res.set('Content-Language', L);

    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = 12;

    const title = T.titreIndex;
    const metaDescription = T.descriptionIndex;
    const canonicalUrl = `${baseUrl || ''}${P}/blog${page > 1 ? `?page=${page}` : ''}`;

    const hreflang = buildHreflangSetForBlogIndex(baseUrl);
    const ogLocale = langues.localeOg(L);
    const ogLocaleAlternate = 'fr_FR';

    const baseLocals = {
      title, metaDescription, canonicalUrl,
      ...hreflang,
      ogTitle: title, ogDescription: metaDescription, ogUrl: canonicalUrl, ogSiteName: brand.NAME, ogType: 'website', ogImage: '',
      ogLocale, ogLocaleAlternate,
      metaRobots: page > 1 ? 'noindex, follow' : 'index, follow',
      featured: null, categories: [], currentCategory: '', q: '',
    };

    if (!dbConnected) {
      return res.render('blog/index', { ...baseLocals, articles: [], popularArticles: [], page: 1, totalPages: 1 });
    }

    const filter = publicBlogFilter({
      isPublished: true,
      [`localizations.${L}.translatedAt`]: { $ne: null },
    }, { lang: L });

    const total = await BlogPost.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const safePage = Math.min(page, totalPages);

    const docs = await BlogPost.find(filter)
      .sort({ publishedAt: -1, createdAt: -1 })
      .skip((safePage - 1) * perPage)
      .limit(perPage)
      .lean();

    const articles = docs.map((d) => {
      const de = locDe(d, L);
      const publishedAt = d.publishedAt || d.createdAt || null;
      return {
        slug: d.slug,
        title: de.title || d.title,
        excerpt: de.excerpt || d.excerpt,
        imageUrl: buildSeoMediaUrl(d.coverImageUrl, de.title || d.title),
        category: d.category && d.category.slug ? { slug: d.category.slug, label: blogCategoryLabelDe(d.category, L) } : null,
        dateLabel: formatDateDE(publishedAt, L),
        readTimeLabel: T.minutes(estimateReadingTimeMinutes(de.contentHtml || '')),
        featured: false,
        url: `${P}/blog/${encodeURIComponent(d.slug)}`,
      };
    });

    const popularDocs = await BlogPost.find(filter)
      .sort({ publishedAt: -1, createdAt: -1 })
      .limit(5)
      .select(`slug title localizations.${L}.title category`)
      .lean();
    const popularArticles = popularDocs.map((p, idx) => ({
      rank: String(idx + 1).padStart(2, '0'),
      title: locDe(p, L).title || p.title,
      meta: `${blogCategoryLabelDe(p.category, L) || 'Blog'} • ${T.recent}`,
      url: `${P}/blog/${encodeURIComponent(p.slug)}`,
    }));

    return res.render('blog/index', {
      ...baseLocals,
      articles,
      popularArticles,
      page: safePage,
      totalPages,
    });
  } catch (err) {
    console.error('[blogDe] index error :', err);
    return res.status(500).render('errors/500', { title: `${T.erreur} - ${brand.NAME}` });
  }
}

// ── Article DE — vue article unique ──────────────────────────────────────

async function getBlogPostDe(req, res) {
  const L = langueDe(req);
  const T = TEXTES[L] || TEXTES.de;
  const P = langues.prefixe(L);
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const baseUrl = getPublicBaseUrlFromReq(req);
    const slugParam = typeof req.params.slug === 'string' ? req.params.slug.trim().toLowerCase() : '';

    res.set('Content-Language', L);

    if (!slugParam) {
      return res.redirect(301, '/blog');
    }
    if (!dbConnected) {
      return res.status(503).render('errors/500', { title: `${T.erreur} - ${brand.NAME}` });
    }

    const post = await BlogPost.findOne(publicBlogFilter({ slug: slugParam, isPublished: true }, { lang: L, page: true })).lean();
    if (!post) {
      // Article DE inexistant → on essaie l'équivalent FR avant de 404.
      return res.redirect(301, `/blog/${encodeURIComponent(slugParam)}`);
    }

    if (!isTranslated(post, L)) {
      // L'article FR existe mais la traduction DE n'est pas faite → 301
      // vers la version FR plutôt que 404 (préserve PageRank + UX). Élimine
      // les ~6 alertes "4XX pages" sur /de/blog/* dans Semrush.
      return res.redirect(301, `/blog/${encodeURIComponent(post.slug)}`);
    }

    const de = post.localizations[L];
    /* Traduction anglaise non relue : servie, jamais indexée. */
    politiqueAnglais.appliquerContenu(req, res, de);
    /* « :::product[slug] » resté en clair dans la traduction : même
       emplacement que dans l'article français, rempli plus bas. */
    const corpsDe = directivesProduitHtml(de.contentHtml || '');
    /* Titre sans l'ancien sigle « CPF » ni l'ancien nom. */
    const titreDe = nettoyageArticle.nettoyerTexte(de.title);

    const canonicalUrl = `${baseUrl || ''}${P}/blog/${encodeURIComponent(post.slug)}`;

    /* Même filtre que le corps pour le résumé et la description Google
       (5 résumés et 4 descriptions promettaient encore « Ratenzahlung »). */
    const sansAllegation = (t) => (t ? nettoyageArticle.nettoyerTexte(claimFilter.filtrer(t, claimFilter.contexteArticle({ scalapayActif: scalapay.estActif() }))) : '');
    const excerptPropre = sansAllegation(de.excerpt);
    const computedDesc = truncateText(stripHtml(excerptPropre || sansAllegation(nettoyageArticle.nettoyerHtml(corpsDe, { lang: L })) || ''), 160);
    const metaDescription = normalizeMetaText(
      (de.seo && de.seo.metaDescription && sansAllegation(de.seo.metaDescription)) || computedDesc
    );
    const titleTag = normalizeMetaText(
      (de.seo && de.seo.metaTitle) ? nettoyageArticle.nettoyerTexte(de.seo.metaTitle) : `${titreDe} - ${brand.NAME}`
    );

    const hreflang = buildHreflangSetForBlogPost(baseUrl, post.slug, post);

    const publishedAt = post.publishedAt || post.createdAt || null;
    /* Dernière modification de la page ALLEMANDE : sa traduction, sinon la
       publication. Jamais updatedAt (plan de reprise SEO, action A4.5). */
    const modifieLe = datesSeo.dateModificationArticleDe(post, L);

    // Réécriture des liens internes /blog/X → /de/blog/X quand X est traduit
    /* Mêmes restes de chaîne que le français, retirés avant la réécriture des
       liens internes (les liens de préproduction deviennent /blog/x, puis
       /de/blog/x) — plan SEO A12. */
    let contentHtml = await rewriteInternalBlogLinks(
      claimFilter.filtrer(
        nettoyageArticle.nettoyerHtml(corpsDe, { lang: L }),
        claimFilter.contexteArticle({ scalapayActif: scalapay.estActif() })
      ),
      post.slug,
      L
    );
    /* Liens vers un article en 410 (/blog/x, /de/blog/x, autoliva.com,
       carpartsfrance.fr) : le texte reste, la balise <a> part. */
    contentHtml = retirerLiensDisparus(contentHtml);

    // Produits liés : on récupère, on construit le CTA inline avec labels DE,
    // on remplace le placeholder <div class="blog-product-cta" data-product-cta="1"></div>.
    let related = [];
    if (Array.isArray(post.relatedProductIds) && post.relatedProductIds.length) {
      related = await Product.find({ _id: { $in: post.relatedProductIds } })
        .select('_id name priceCents imageUrl slug ' + champsProduitTraduit(L) + ' ' + blogProductCta.CHAMPS_FICHE)
        .lean();
    }

    /* L'allemand n'avait pas le repli du français : sans couverture, la page
       partait sans og:image ni image de JSON-LD. Il lui fallait donc attendre
       que les produits liés soient chargés. Même règle qu'en français : une
       image dont le fichier a disparu compte comme absente, et le repli prend
       le relais avec la photo du premier produit lié. */
    const imagePremierProduitLie = (related.find((p) => p && p.imageUrl) || {}).imageUrl || '';
    const absentsCouverture = await mediaStorage.idsAbsentsEnCache([
      post.coverImageUrl,
      post.seo && post.seo.ogImageUrl,
      imagePremierProduitLie,
    ]);
    const siVivante = (url) => (url && !mediaStorage.estMediaAbsent(url, absentsCouverture) ? url : '');
    const couvertureEffective = siVivante(post.coverImageUrl) || siVivante(imagePremierProduitLie);
    const ogImageRaw = siVivante(post.seo && post.seo.ogImageUrl) || couvertureEffective;
    const ogImage = ogImageRaw ? resolveAbsoluteUrl(baseUrl, ogImageRaw) : '';

    const relatedProducts = (related || []).map((p) => {
      const priceEuros = Number.isFinite(p.priceCents) ? (p.priceCents / 100).toFixed(2).replace('.', ',') : '';
      const nom = produitNomDe(p, L);
      return {
        id: String(p._id),
        name: nom,
        priceLabel: priceEuros ? (L === 'en' ? `€${priceEuros.replace(',', '.')} ${T.ttc}` : `${priceEuros} € ${T.ttc}`) : '',
        imageUrl: buildSeoMediaUrl(p.imageUrl, nom),
        url: produitUrlDe(p, L),
      };
    });

    /* « :::product » : la 1re fiche liée ; « :::product[slug] » : la fiche de
       ce slug si elle est publiée. Sans fiche, l'emplacement disparaît — ni
       directive en clair, ni cadre vide. */
    const slugsNommes = slugsEncadresProduit(contentHtml);
    const fichesNommees = slugsNommes.length
      ? await Product.find({ slug: { $in: slugsNommes }, isPublished: { $in: [true, null] } })
        .select('_id name priceCents imageUrl slug ' + champsProduitTraduit(L) + ' ' + blogProductCta.CHAMPS_FICHE)
        .lean()
      : [];
    const ficheParSlug = new Map(fichesNommees.map((p) => [p.slug, p]));
    contentHtml = remplirEncadresProduit(contentHtml, {
      nomme: (slug) => (ficheParSlug.has(slug) ? buildGermanProductCta(ficheParSlug.get(slug), L) : ''),
      lie: () => (related.length ? buildGermanProductCta(related[0], L) : ''),
    });

    // Articles similaires : uniquement parmi ceux traduits en DE, même catégorie
    const similarDocs = await BlogPost.find(publicBlogFilter({
      isPublished: true,
      slug: { $ne: post.slug },
      [`localizations.${L}.translatedAt`]: { $ne: null },
      ...(post.category && post.category.slug ? { 'category.slug': post.category.slug } : {}),
    }, { lang: L }))
      .sort({ publishedAt: -1, createdAt: -1 })
      .limit(4)
      .select(`slug title localizations.${L}.title coverImageUrl`)
      .lean();

    const similarPosts = similarDocs.map((s) => {
      const sDe = locDe(s, L);
      return {
        slug: s.slug,
        title: sDe.title || s.title,
        imageUrl: buildSeoMediaUrl(s.coverImageUrl, sDe.title || s.title),
        url: `${P}/blog/${encodeURIComponent(s.slug)}`,
      };
    });

    const breadcrumbItems = [
      { '@type': 'ListItem', position: 1, name: T.accueil, item: `${baseUrl || ''}${P}` },
      { '@type': 'ListItem', position: 2, name: 'Blog',    item: `${baseUrl || ''}${P}/blog` },
      { '@type': 'ListItem', position: 3, name: titreDe,      item: canonicalUrl },
    ];

    const jsonLd = toSafeJsonLd({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'BlogPosting',
          headline: titreDe,
          description: computedDesc || undefined,
          image: ogImage ? [ogImage] : undefined,
          datePublished: publishedAt ? new Date(publishedAt).toISOString() : undefined,
          dateModified: datesSeo.isoPasse(modifieLe) || undefined,
          inLanguage: langues.LANGUES[L].hreflang,
          author: signatureArticle.signature(post, { lang: L, marque: brand.NAME, baseUrl }).auteurJsonLd,
          publisher: {
            '@type': 'Organization',
            name: brand.NAME,
            url: baseUrl || undefined,
            logo: {
              '@type': 'ImageObject',
              url: baseUrl ? `${baseUrl}/images/logo-v2.png` : '/images/logo-v2.png',
            },
          },
          mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
        },
        { '@type': 'BreadcrumbList', itemListElement: breadcrumbItems },
      ],
    });

    return res.render('blog/show', {
      title: titleTag,
      metaDescription,
      canonicalUrl,
      ...hreflang,
      ogTitle: titleTag,
      ogDescription: metaDescription,
      ogUrl: canonicalUrl,
      ogSiteName: brand.NAME,
      ogType: 'article',
      ogLocale: langues.localeOg(L),
      ogLocaleAlternate: 'fr_FR',
      ogArticlePublishedTime: publishedAt ? new Date(publishedAt).toISOString() : '',
      ogArticleModifiedTime:  datesSeo.isoPasse(modifieLe),
      ogImage,
      jsonLd,
      metaRobots: 'index, follow',
      post: {
        title: titreDe,
        slug: post.slug,
        excerpt: excerptPropre || computedDesc,
        coverImageUrl: buildSeoMediaUrl(couvertureEffective, de.title),
        category: post.category && post.category.slug ? { slug: post.category.slug, label: blogCategoryLabelDe(post.category, L) } : null,
        ...(() => {
          const signe = signatureArticle.signature(post, { lang: L, marque: brand.NAME, baseUrl });
          return { authorName: signe.nom, verification: signe.verification, mentionIa: signe.mentionIa };
        })(),
        dateLabel: formatDateDE(publishedAt, L),
        readingTimeLabel: T.lecture(estimateReadingTimeMinutes(de.contentHtml)),
        contentHtml: contentHtml || '',
      },
      relatedProducts,
      similarPosts,
      blogLinking: { detectedVehicleLandings: [] }, // Phase 3 (landing véhicules pas encore traduits)
    });
  } catch (err) {
    console.error('[blogDe] post error :', err);
    return res.status(500).render('errors/500', { title: `${T.erreur} - ${brand.NAME}` });
  }
}

module.exports = {
  getBlogIndexDe,
  getBlogPostDe,
  LANG_PREFIX,
};
