const mongoose = require('mongoose');

const BlogPost = require('../models/BlogPost');
const Product = require('../models/Product');
const { buildProductPublicPath, getPublicBaseUrlFromReq } = require('../services/productPublic');
const blogProductCta = require('../services/blogProductCta');
const nettoyageArticle = require('../services/nettoyageArticle');
const signatureArticle = require('../services/signatureArticle');
const claimFilter = require('../services/claimFilter');
const scalapay = require('../services/scalapay');
const { markdownToHtml, escapeHtml, directivesProduitHtml, slugsEncadresProduit, remplirEncadresProduit } = require('../services/blogContent');
const { buildHreflangSet, listeHreflang } = require('../services/i18n');
const langues = require('../config/langues');
const mediaStorage = require('../services/mediaStorage');
const { buildSeoMediaUrl } = mediaStorage;
const brand = require('../config/brand');
const datesSeo = require('../services/datesSeo');
/* Politique d'indexation (plan de reprise SEO du 14/09/2026, action A5.5) :
   toute requête publique passe par publicBlogFilter — les articles en 410
   n'apparaissent nulle part, ceux en noindex quittent les listes. */
const { publicBlogFilter, retirerLiensDisparus, articlesAMailler } = require('../services/seoIndexPolicy');
const titreSeo = require('../services/titreSeo');
const pagesFamilles = require('../services/pagesFamilles');

function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/* Title SEO : 60 caractères au plus, coupé entre deux mots, sans « … », les
 * codes (DQ200, P17BF, références) jamais coupés — audit SEO du 11/11/2026,
 * services/titreSeo.js. La marque « | Autoliva » est gardée tant que le texte
 * coupé reste parlant (title ≠ h1, alertes Semrush). */
function clampSeoTitle(t) {
  if (!t) return t;
  const { texte, suffixe } = titreSeo.separerSuffixe(String(t), brand.NAME);
  return titreSeo.ajusterTitre(texte, { suffixe, modeSuffixe: 'prefere' });
}

function normalizeComparableText(value) {
  let input = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!input) return '';
  try {
    input = input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  } catch (e) {
  }
  input = input.replace(/[^a-z0-9\s-]/g, ' ');
  input = input.replace(/\s+/g, ' ').trim();
  return input;
}

function getComparableTokens(value) {
  const normalized = normalizeComparableText(value);
  if (!normalized) return [];
  const stop = new Set(['et', 'de', 'la', 'le', 'les', 'des', 'du', 'un', 'une', 'd', 'a', 'au', 'aux']);
  return normalized
    .split(' ')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => t.length >= 3)
    .filter((t) => !stop.has(t));
}

function stripDuplicateLeadingTitleFromMarkdown(markdown, title) {
  const raw = typeof markdown === 'string' ? markdown.replace(/\r\n?/g, '\n') : '';
  if (!raw.trim()) return '';

  const titleTokens = getComparableTokens(title);
  if (!titleTokens.length) return raw;

  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length) return raw;

  const first = lines[i].trim();
  const boldOnly = /^\*\*([^*]+)\*\*$/.exec(first);
  const h1 = /^#\s+(.+)$/.exec(first);
  const candidate = boldOnly ? boldOnly[1].trim() : h1 ? h1[1].trim() : '';
  if (!candidate) return raw;

  const candTokens = getComparableTokens(candidate);
  if (!candTokens.length) return raw;

  const titleSet = new Set(titleTokens);
  const candSet = new Set(candTokens);
  let common = 0;
  for (const t of candSet) {
    if (titleSet.has(t)) common += 1;
  }
  const minLen = Math.min(titleSet.size, candSet.size) || 1;
  const similarity = common / minLen;

  const containsCore = titleSet.has('boite') && titleSet.has('transfert') && candSet.has('boite') && candSet.has('transfert');
  const looksDuplicate = (common >= 4 && similarity >= 0.6) || (containsCore && common >= 3);
  if (!looksDuplicate) return raw;

  lines.splice(i, 1);
  if (i < lines.length && !lines[i].trim()) lines.splice(i, 1);
  return lines.join('\n').trim();
}

function stripLeadingParagraphFromMarkdown(markdown) {
  const raw = typeof markdown === 'string' ? markdown.replace(/\r\n?/g, '\n') : '';
  if (!raw.trim()) return '';
  const lines = raw.split('\n');

  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length) return raw;

  const first = lines[i].trim();
  const isStructural = first.startsWith('# ')
    || first.startsWith('## ')
    || first.startsWith('### ')
    || first.startsWith('```')
    || first.startsWith('>')
    || first === '---'
    || first === '***'
    || /^(-|\*)\s+/.test(first)
    || /^\*\*([^*]+)\*\*$/.test(first)
    || /^\d+[).]\s+/.test(first);

  if (isStructural) return raw;

  let j = i;
  while (j < lines.length && lines[j].trim()) j += 1;
  lines.splice(i, j - i);

  while (i < lines.length && !lines[i].trim()) lines.splice(i, 1);
  return lines.join('\n').trim();
}

function stripLeadingSeoNoiseFromMarkdown(markdown) {
  const raw = typeof markdown === 'string' ? markdown.replace(/\r\n?/g, '\n') : '';
  if (!raw.trim()) return '';

  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length) return raw;

  const maxScan = Math.min(lines.length, i + 15);
  let removed = 0;

  for (let k = i; k < maxScan; k += 1) {
    const t = String(lines[k] || '').trim();
    if (!t) break;
    const low = normalizeComparableText(t);
    const isMetaTitle = low.startsWith('meta title') || low.startsWith('metatitle') || low.startsWith('seo title');
    const isMetaDesc = low.startsWith('meta description') || low.startsWith('metadescription') || low.startsWith('seo description');
    const isSlug = low.startsWith('slug');
    const isPrimaryKw = low.startsWith('mot cle principal') || low.startsWith('mot-cl') || low.startsWith('mot cle');
    const isSecondaryKw = low.startsWith('mots cles secondaires') || low.startsWith('mots cles');
    const hasSep = t.includes(':') || t.includes(' - ') || t.includes('—');
    const isSeoLine = (isMetaTitle || isMetaDesc || isSlug || isPrimaryKw || isSecondaryKw) && hasSep;
    if (!isSeoLine) break;
    lines[k] = '';
    removed += 1;
  }

  if (!removed) return raw;
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripLeadingHorizontalRulesFromMarkdown(markdown) {
  const raw = typeof markdown === 'string' ? markdown.replace(/\r\n?/g, '\n') : '';
  if (!raw.trim()) return '';

  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length) return raw;

  let removed = 0;
  for (let k = i; k < Math.min(lines.length, i + 10); k += 1) {
    const t = String(lines[k] || '').trim();
    if (!t) continue;
    if (t === '---' || t === '***') {
      lines[k] = '';
      removed += 1;
      continue;
    }
    break;
  }

  if (!removed) return raw;
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripLeadingSommaireSectionFromMarkdown(markdown) {
  const raw = typeof markdown === 'string' ? markdown.replace(/\r\n?/g, '\n') : '';
  if (!raw.trim()) return '';

  const lines = raw.split('\n');
  const maxScan = Math.min(lines.length, 120);

  function isSommaireHeading(line) {
    const t = String(line || '').trim();
    if (!t) return false;
    const h = /^(#{1,4})\s+(.+)$/.exec(t);
    const bold = /^\*\*([^*]+)\*\*$/.exec(t);
    const candidate = h ? h[2] : bold ? bold[1] : '';
    if (!candidate) return false;
    return normalizeComparableText(candidate) === 'sommaire';
  }

  function isListLine(line) {
    const t = String(line || '').trim();
    if (!t) return false;
    return /^(-|\*)\s+/.test(t) || /^\d+[).]\s+/.test(t);
  }

  let start = -1;
  for (let i = 0; i < maxScan; i += 1) {
    if (isSommaireHeading(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return raw;

  let j = start + 1;
  while (j < lines.length && !lines[j].trim()) j += 1;

  let hasList = false;
  while (j < lines.length) {
    const t = String(lines[j] || '').trim();
    if (!t) {
      j += 1;
      if (hasList) break;
      continue;
    }
    if (isListLine(t)) {
      hasList = true;
      j += 1;
      continue;
    }
    if (!hasList) return raw;
    break;
  }

  if (!hasList) return raw;

  lines.splice(start, Math.max(1, j - start));
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function getPostContentHtml(post) {
  if (!post) return '';
  if (typeof post.contentMarkdown === 'string' && post.contentMarkdown.trim()) {
    return markdownToHtml(nettoyageArticle.nettoyerMarkdown(post.contentMarkdown));
  }
  if (typeof post.contentHtml === 'string' && post.contentHtml.trim()) return post.contentHtml;
  return '';
}

/* Markdown tel que la page l'affiche : restes de la chaîne retirés (en-tête
   YAML, JSON-LD collé, marqueurs), titre répété en tête, lignes « Meta
   title : … », sommaire et filets de tête. '' si l'article n'a pas de
   Markdown. */
function markdownAffiche(post) {
  const cleanedMarkdown = (post && typeof post.contentMarkdown === 'string' && post.contentMarkdown.trim())
    ? stripLeadingSommaireSectionFromMarkdown(
        stripLeadingSeoNoiseFromMarkdown(
          stripDuplicateLeadingTitleFromMarkdown(nettoyageArticle.nettoyerMarkdown(post.contentMarkdown), post.title)
        )
      )
    : '';
  return cleanedMarkdown ? stripLeadingHorizontalRulesFromMarkdown(cleanedMarkdown) : '';
}

function normalizeMetaText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function truncateText(value, max) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return '';
  if (!Number.isFinite(max) || max <= 0) return input;
  if (input.length <= max) return input;
  return `${input.slice(0, Math.max(0, max - 1)).trim()}…`;
}

function stripHtml(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function toSafeJsonLd(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function formatDateFR(value) {
  try {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' }).format(d);
  } catch (err) {
    return '';
  }
}

/**
 * Fallback couverture : pour une liste d'articles, résout l'image principale du
 * 1er produit lié des articles SANS coverImageUrl. Retourne (docId|slug) -> imageUrl.
 * Une seule requête produits (pas de N+1).
 */
async function resolveRelatedCoverMap(docs) {
  const map = new Map();
  const wanted = new Map(); // productId -> [clés d'articles]
  for (const d of docs || []) {
    if (!d || d.coverImageUrl) continue;
    const pid = Array.isArray(d.relatedProductIds) && d.relatedProductIds[0] ? String(d.relatedProductIds[0]) : '';
    if (!pid) continue;
    const key = String(d.slug || d._id || '');
    if (!wanted.has(pid)) wanted.set(pid, []);
    wanted.get(pid).push(key);
  }
  if (!wanted.size) return map;
  const prods = await Product.find({ _id: { $in: [...wanted.keys()] } }).select('_id imageUrl').lean();
  for (const p of prods) {
    if (!p || !p.imageUrl) continue;
    for (const key of wanted.get(String(p._id)) || []) map.set(key, p.imageUrl);
  }
  return map;
}

function clampInt(value, { min, max, fallback } = {}) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  if (Number.isFinite(min) && floored < min) return min;
  if (Number.isFinite(max) && floored > max) return max;
  return floored;
}

/* ~200 mots par minute, arrondi, 1 minute au moins. */
function estimateReadingTimeMinutes(text) {
  const plain = stripHtml(text);
  const words = plain ? plain.split(/\s+/).filter(Boolean).length : 0;
  return clampInt(Math.round(words / 200), { min: 1, max: 60, fallback: 1 });
}

/**
 * Temps de lecture d'un article : TOUJOURS recalculé, jamais lu en base.
 * La valeur stockée (readingTimeMinutes) venait de la chaîne de génération :
 * un article de 210 mots annonçait « 7 min » (audit du 25/09/2026). On compte
 * le corps tel qu'il s'affiche, restes de la chaîne retirés ; même calcul sur
 * la liste du blog et sur l'article, qui disent donc le même chiffre.
 */
function tempsDeLecture(post) {
  const md = markdownAffiche(post);
  const html = md ? markdownToHtml(md) : getPostContentHtml(post);
  return estimateReadingTimeMinutes(nettoyageArticle.nettoyerHtml(html || '', { lang: 'fr' }));
}

function resolveAbsoluteUrl(baseUrl, rawUrl) {
  const input = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!input) return '';
  if (/^https?:\/\//i.test(input)) return input;
  if (!baseUrl) return input;
  if (input.startsWith('/')) return `${baseUrl}${input}`;
  return `${baseUrl}/${input}`;
}

function buildBlogIndexUrl(baseUrl, query = {}) {
  const q = getTrimmedString(query.q);
  const category = getTrimmedString(query.category);
  const page = Number(query.page);

  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (category) params.set('category', category);
  if (Number.isFinite(page) && page > 1) params.set('page', String(page));

  const qs = params.toString();
  const path = qs ? `/blog?${qs}` : '/blog';
  if (!baseUrl) return path;
  return `${baseUrl}${path}`;
}

function buildCategories(articles) {
  const map = new Map();
  for (const a of articles || []) {
    if (!a || !a.category || !a.category.slug) continue;
    const slug = getTrimmedString(a.category.slug);
    const label = getTrimmedString(a.category.label) || slug;
    if (!slug) continue;
    if (!map.has(slug)) map.set(slug, { slug, label });
  }
  return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label, 'fr'));
}

function getBlogIndex(req, res) {
  (async () => {
    const dbConnected = mongoose.connection.readyState === 1;
    const baseUrl = getPublicBaseUrlFromReq(req);
    const langPrefix = req.lang === 'en' ? '/en' : '';
    const pathWithoutLang = res.locals.currentPathWithoutLang || req.path;
    const hreflang = buildHreflangSet(baseUrl, pathWithoutLang);

    const q = getTrimmedString(req.query.q);
    const category = getTrimmedString(req.query.category);
    const page = Math.max(1, Number(req.query.page) || 1);

    const title = clampSeoTitle(`${brand.NAME} | Blog Expertise Automobile`);
    const metaDescription =
      "Guides techniques, conseils d'entretien et expertise automobile : retrouvez nos articles pour mieux choisir, diagnostiquer et entretenir vos pièces.";

    const shouldNoIndex = Boolean(q) || Boolean(category) || page > 1;
    const metaRobots = shouldNoIndex ? 'noindex, follow' : res.locals.metaRobots;

    const ogTitle = title;
    const ogDescription = normalizeMetaText(metaDescription);
    const ogType = 'website';

    if (!dbConnected) {
      const canonicalUrl = buildBlogIndexUrl(baseUrl, { q, category, page: 1 });
      const ogUrl = canonicalUrl;
      return res.render('blog/index', {
        title,
        metaDescription: normalizeMetaText(metaDescription),
        canonicalUrl,
        ...hreflang,
        ogTitle,
        ogDescription,
        ogUrl,
        ogSiteName: brand.NAME,
        ogType,
        ogImage: '',
        metaRobots,
        featured: null,
        categories: [],
        currentCategory: category,
        q,
        articles: [],
        popularArticles: [],
        page: 1,
        totalPages: 1,
      });
    }

    const featuredDoc = await BlogPost.findOne(publicBlogFilter({ isPublished: true, isFeatured: true }))
      .sort({ publishedAt: -1, createdAt: -1 })
      .lean();

    const baseFilter = { isPublished: true };
    if (category) {
      baseFilter['category.slug'] = category;
    }
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      baseFilter.$or = [{ title: { $regex: rx } }, { excerpt: { $regex: rx } }];
    }

    const showFeatured = !q && !category && page <= 1;

    const listingFilter = publicBlogFilter({
      ...baseFilter,
      ...((showFeatured && featuredDoc && featuredDoc.slug) ? { slug: { $ne: featuredDoc.slug } } : {}),
    });

    const perPage = 12;
    const total = await BlogPost.countDocuments(listingFilter);
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const safePage = Math.min(page, totalPages);

    const docs = await BlogPost.find(listingFilter)
      .sort({ publishedAt: -1, createdAt: -1 })
      .skip((safePage - 1) * perPage)
      .limit(perPage)
      .lean();

    const allForCategories = await BlogPost.find(publicBlogFilter({ isPublished: true }))
      .select('category')
      .lean();

    // Fallback couverture (image du produit lié) pour les cartes sans image.
    const coverMap = await resolveRelatedCoverMap([featuredDoc, ...docs].filter(Boolean));
    const coverFor = (d) => (d && d.coverImageUrl) || (d ? coverMap.get(String(d.slug || d._id || '')) : '') || '';

    const mappedAll = docs.map((d) => {
      const publishedAt = d && d.publishedAt ? d.publishedAt : d && d.createdAt ? d.createdAt : null;
      const minutes = tempsDeLecture(d);

      return {
        slug: d.slug,
        title: nettoyageArticle.nettoyerTexte(d.title),
        excerpt: nettoyageArticle.nettoyerTexte(d.excerpt),
        imageUrl: buildSeoMediaUrl(coverFor(d), d.title),
        category: d.category && d.category.slug ? { slug: d.category.slug, label: d.category.label || d.category.slug } : null,
        dateLabel: formatDateFR(publishedAt),
        readTimeLabel: `${minutes} min`,
        featured: d.isFeatured === true,
        url: `/blog/${encodeURIComponent(d.slug)}`,
      };
    });

    const categories = buildCategories(
      (allForCategories || []).map((d) => ({
        category: d && d.category ? d.category : null,
      }))
    );

    const featured = showFeatured && featuredDoc
      ? {
          slug: featuredDoc.slug,
          title: nettoyageArticle.nettoyerTexte(featuredDoc.title),
          excerpt: nettoyageArticle.nettoyerTexte(featuredDoc.excerpt),
          imageUrl: buildSeoMediaUrl(coverFor(featuredDoc), featuredDoc.title),
          category: featuredDoc.category && featuredDoc.category.slug ? { slug: featuredDoc.category.slug, label: featuredDoc.category.label || featuredDoc.category.slug } : null,
          dateLabel: formatDateFR(featuredDoc.publishedAt || featuredDoc.createdAt),
          readTimeLabel: `${tempsDeLecture(featuredDoc)} min`,
          url: `/blog/${encodeURIComponent(featuredDoc.slug)}`,
        }
      : null;

    const canonicalUrl = buildBlogIndexUrl(baseUrl, { q, category, page: safePage });
    const ogUrl = canonicalUrl;

    const ogImage = featured && featured.imageUrl ? resolveAbsoluteUrl(baseUrl, featured.imageUrl) : '';

    const blogBreadcrumbJsonLd = toSafeJsonLd({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Accueil', item: baseUrl ? `${baseUrl}/` : '/' },
        { '@type': 'ListItem', position: 2, name: 'Blog', item: canonicalUrl },
      ],
    });

    const popularArticles = await BlogPost.find(publicBlogFilter({ isPublished: true }))
      .sort({ publishedAt: -1, createdAt: -1 })
      .limit(5)
      .select('slug title category')
      .lean();

    const popularView = (popularArticles || []).map((p, idx) => ({
      rank: String(idx + 1).padStart(2, '0'),
      title: nettoyageArticle.nettoyerTexte(p.title),
      meta: `${(p.category && p.category.label) ? p.category.label : 'Blog'} • récent`,
      url: `/blog/${encodeURIComponent(p.slug)}`,
    }));

    return res.render('blog/index', {
      title,
      metaDescription: normalizeMetaText(metaDescription),
      canonicalUrl,
      ...hreflang,
      ogTitle,
      ogDescription,
      ogUrl,
      ogSiteName: brand.NAME,
      ogType,
      ogImage,
      metaRobots,
      jsonLd: blogBreadcrumbJsonLd,
      featured,
      categories,
      currentCategory: category,
      q,
      articles: mappedAll,
      popularArticles: popularView,
      page: safePage,
      totalPages,
    });
  })().catch((err) => {
    console.error(err);
    return res.status(500).render('errors/500', { title: `Erreur - ${brand.NAME}` });
  });
}

function buildBlogPostCanonical(baseUrl, slug) {
  const path = `/blog/${encodeURIComponent(slug)}`;
  return baseUrl ? `${baseUrl}${path}` : path;
}

async function getBlogPost(req, res) {
  return (async () => {
    const dbConnected = mongoose.connection.readyState === 1;
    const baseUrl = getPublicBaseUrlFromReq(req);
    const langPrefix = req.lang === 'en' ? '/en' : '';
    const pathWithoutLang = res.locals.currentPathWithoutLang || req.path;
    const hreflang = buildHreflangSet(baseUrl, pathWithoutLang);

    const slugParam = typeof req.params.slug === 'string' ? req.params.slug.trim().toLowerCase() : '';
    if (!slugParam) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    if (!dbConnected) {
      return res.status(503).render('errors/500', { title: `Erreur - ${brand.NAME}` });
    }

    /* L'article lui-même reste servi quand il sort de Google (noindex) : seul
       le 410 l'écarte — et le middleware de la politique a déjà répondu. */
    const post = await BlogPost.findOne(publicBlogFilter({ slug: slugParam, isPublished: true }, { page: true })).lean();
    if (!post) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    /* Hreflang des traductions : quand cet article a une traduction publiée
     * (allemande, anglaise), on surcharge le hreflang standard pour déclarer
     * les alternatives et la réciprocité à Google. L'anglais n'est déclaré
     * qu'ouvert et relu (services/i18n.js, listeHreflang). */
    {
      const _alternatives = {};
      for (const _l of langues.CALQUES) {
        if (!langues.estCalque(_l)) continue;
        const _loc = post.localizations && post.localizations[_l];
        if (!(_loc && _loc.translatedAt)) continue;
        const _href = `${baseUrl || ''}${langues.prefixe(_l)}/blog/${encodeURIComponent(post.slug)}`;
        _alternatives[_l] = _l === 'en' ? { href: _href, relu: !!_loc.reviewedAt } : _href;
      }
      if (Object.keys(_alternatives).length) {
        hreflang.hreflangTags = listeHreflang(`${baseUrl || ''}/blog/${encodeURIComponent(post.slug)}`, _alternatives);
      }
    }

    const finalMarkdown = markdownAffiche(post);

    /* « :::product[slug] » resté en clair dans un corps HTML : même
       emplacement que dans le Markdown, rempli plus bas. */
    let contentHtml = directivesProduitHtml(finalMarkdown
      ? markdownToHtml(finalMarkdown)
      : getPostContentHtml(post));
    /* Titre de l'article : ancien sigle « CPF » et ancien nom retirés, dans
       le H1, le <title>, le JSON-LD et le fil d'Ariane. */
    const titreArticle = nettoyageArticle.nettoyerTexte(post.title);

    const canonicalUrl = (() => {
      const customPath = post.seo && post.seo.canonicalPath ? post.seo.canonicalPath.trim() : '';
      if (customPath) {
        /* Si l'override DB pointe vers un AUTRE domaine que le host courant
         * (cas des articles migrés depuis carpartsfrance.fr : la canonical
         * stockée contient encore l'ancien domaine ET un slug différent),
         * on ignore le host stocké et on garde uniquement le chemin local
         * pour éviter les "non-canonical URL" dans le sitemap (cause des
         * 2 alertes Semrush "wrong pages found in sitemap.xml"). */
        if (/^https?:\/\//i.test(customPath)) {
          try {
            const parsed = new URL(customPath);
            const currentHost = baseUrl ? new URL(baseUrl).host : '';
            if (currentHost && parsed.host !== currentHost) {
              // Domaine différent → on ignore le custom canonical, on retombe
              // sur le canonical par défaut basé sur le slug courant.
              return buildBlogPostCanonical(baseUrl, post.slug);
            }
          } catch (e) {
            // URL malformée → fallback au canonical par défaut.
            return buildBlogPostCanonical(baseUrl, post.slug);
          }
        }
        return resolveAbsoluteUrl(baseUrl, customPath);
      }
      return buildBlogPostCanonical(baseUrl, post.slug);
    })();

    /* Résumé et description Google passent par le même filtre que le corps :
       9 résumés et 13 descriptions promettaient encore le 3x, et le résumé
       s'affiche juste au-dessus du texte filtré. Calculés sur le corps
       NETTOYÉ, pas sur le brut (JSON-LD collé en tête d'article). Un texte
       vidé par le filtre retombe sur le suivant. Plan SEO A11. */
    const sansAllegation = (t) => (t ? nettoyageArticle.nettoyerTexte(claimFilter.filtrer(t, claimFilter.contexteArticle({ scalapayActif: scalapay.estActif() }))) : '');
    const excerptPropre = sansAllegation(post.excerpt);
    const computedDesc = truncateText(stripHtml(excerptPropre || sansAllegation(nettoyageArticle.nettoyerHtml(contentHtml || '', { lang: 'fr' })) || ''), 160);
    const metaDescription = normalizeMetaText((post.seo && post.seo.metaDescription && sansAllegation(post.seo.metaDescription)) || computedDesc);
    /* Title : on garantit toujours le suffix " | Autoliva" pour éviter que
     * <title> et <h1> soient identiques (cause des 14 alertes Semrush
     * "duplicate H1 and title tags" sur les articles blog). Si le DB
     * metaTitle override est sans suffix, on l'ajoute ; sinon on respecte
     * le format de l'éditeur. clampSeoTitle gère ensuite la limite 60 char. */
    function ensureBrandSuffixOnBlogTitle(t) {
      if (!t) return t;
      const trimmed = String(t).trim();
      const lower = trimmed.toLowerCase();
      const lowerName = brand.NAME.toLowerCase();
      // Si la marque est déjà en queue (suffix complet), on respecte.
      if (lower.endsWith(`| ${lowerName}`) || lower.endsWith(`- ${lowerName}`) || lower.endsWith(lowerName)) {
        return trimmed;
      }
      return `${trimmed} | ${brand.NAME}`;
    }
    const rawTitle = post.seo && post.seo.metaTitle
      ? ensureBrandSuffixOnBlogTitle(nettoyageArticle.nettoyerTexte(post.seo.metaTitle))
      : `${titreArticle} | ${brand.NAME}`;
    const title = clampSeoTitle(normalizeMetaText(rawTitle));

    const excerptForView = excerptPropre || computedDesc;

    if (!post.excerpt && finalMarkdown) {
      const withoutLeadParagraph = stripLeadingParagraphFromMarkdown(finalMarkdown);
      if (withoutLeadParagraph && withoutLeadParagraph !== finalMarkdown) {
        contentHtml = markdownToHtml(withoutLeadParagraph);
      }
    }

    const ogTitle = title;
    const ogDescription = metaDescription;
    const ogUrl = canonicalUrl;
    const ogType = 'article';
    let related = [];
    if (Array.isArray(post.relatedProductIds) && post.relatedProductIds.length) {
      related = await Product.find({ _id: { $in: post.relatedProductIds } })
        .select('_id name priceCents imageUrl slug ' + blogProductCta.CHAMPS_FICHE)
        .lean();
    }

    // Couverture : image de l'article ; à défaut, image principale du 1er produit lié.
    const relatedMainImage = (related.find((p) => p && p.imageUrl) || {}).imageUrl || '';
    /* Une adresse qui pointe vers un fichier disparu est une chaîne bien
       remplie : pour le code elle « existe », et le repli ci-dessous ne se
       déclenchait donc jamais. Résultat, pendant des mois, 191 articles ont
       affiché un carré gris — et l'ont envoyé en og:image à Google et aux
       réseaux. On traite désormais une image morte comme une image absente,
       ce qui rend au repli son rôle. En cache : les couvertures sont très
       partagées, une seule lecture sert tout le monde. */
    const absentsCouverture = await mediaStorage.idsAbsentsEnCache([
      post.coverImageUrl,
      post.seo && post.seo.ogImageUrl,
      relatedMainImage,
    ]);
    const siVivante = (url) => (url && !mediaStorage.estMediaAbsent(url, absentsCouverture) ? url : '');
    const effectiveCoverImageUrl = siVivante(post.coverImageUrl) || siVivante(relatedMainImage);

    const ogImageRaw = siVivante(post.seo && post.seo.ogImageUrl) || effectiveCoverImageUrl;
    const ogImage = ogImageRaw ? resolveAbsoluteUrl(baseUrl, ogImageRaw) : '';

    const publishedAt = post.publishedAt || post.createdAt || null;
    /* Dernière modification annoncée (JSON-LD dateModified, article:
       modified_time) : la publication, jamais updatedAt — une écriture en
       masse du 08/09 avait daté du jour 1 173 articles inchangés. Plan de
       reprise SEO du 14/09/2026, action A4.5 ; la date de relecture humaine
       (A12) viendra s'y substituer. */
    const modifieLe = datesSeo.dateModificationArticle(post);
    const readingTimeMinutes = tempsDeLecture(post);

    const relatedView = (related || []).map((p) => {
      const priceEuros = Number.isFinite(p.priceCents) ? (p.priceCents / 100).toFixed(2).replace('.', ',') : '';
      return {
        id: String(p._id),
        name: p.name || '',
        priceLabel: priceEuros ? `${priceEuros} €` : '',
        imageUrl: buildSeoMediaUrl(p.imageUrl, p.name),
        url: buildProductPublicPath(p),
      };
    });

    /* Restes de la chaîne de production retirés À L'AFFICHAGE (JSON-LD collé
       dans le texte, titres « cocon / satellite », ancien nom, liens vers la
       préproduction coupée) — plan SEO A12. Avant l'encadré produit et avant
       le retrait des liens vers les articles en 410, pour que les liens
       réécrits y passent aussi. */
    contentHtml = nettoyageArticle.nettoyerHtml(contentHtml, { lang: 'fr' });
    /* Mêmes promesses non prouvées que les fiches (3x/4x tant que Scalapay
       est coupé, ISO 9001, « nos ateliers »…) : 303 articles promettaient
       encore le paiement en plusieurs fois. Plan SEO A11. */
    contentHtml = claimFilter.filtrer(contentHtml, claimFilter.contexteArticle({ scalapayActif: scalapay.estActif() }));
    const signe = signatureArticle.signature(post, { lang: 'fr', marque: brand.NAME, baseUrl });

    /* L'encadré ne promet plus que ce que dit la fiche (état, garantie,
       délai, 3x seulement si Scalapay est actif) — plan SEO A11.
       « :::product » : la 1re fiche liée à l'article. « :::product[slug] » :
       la fiche de ce slug, si elle existe et est publiée. Sans fiche,
       l'emplacement disparaît — ni directive en clair, ni cadre vide. */
    const cta = (p) => blogProductCta.construireCta(p, {
      lang: 'fr',
      url: buildProductPublicPath(p),
      nom: p.name || '',
    });
    const slugsNommes = slugsEncadresProduit(contentHtml);
    const fichesNommees = slugsNommes.length
      ? await Product.find({ slug: { $in: slugsNommes }, isPublished: { $in: [true, null] } })
        .select('_id name priceCents imageUrl slug ' + blogProductCta.CHAMPS_FICHE)
        .lean()
      : [];
    const ficheParSlug = new Map(fichesNommees.map((p) => [p.slug, p]));
    contentHtml = remplirEncadresProduit(contentHtml, {
      nomme: (slug) => (ficheParSlug.has(slug) ? cta(ficheParSlug.get(slug)) : ''),
      lie: () => (related.length ? cta(related[0]) : ''),
    });

    /* Liens vers un article en 410 : le texte reste, la balise <a> part — dans
       les trois écritures de l'adresse (plan SEO A5.5). */
    contentHtml = retirerLiensDisparus(contentHtml);

    let similarDocs = await BlogPost.find(publicBlogFilter({
      isPublished: true,
      slug: { $ne: post.slug },
      ...(post.category && post.category.slug ? { 'category.slug': post.category.slug } : {}),
    }))
      .sort({ publishedAt: -1, createdAt: -1 })
      .limit(4)
      .select('slug title coverImageUrl relatedProductIds')
      .lean();

    /* Articles gardés qui n'ont plus aucun lien depuis un autre article gardé
       (kept-posts-need-inlinks.txt) : chacun est placé en tête du bloc
       « articles similaires » d'un article gardé — rien tant que ni « blog »
       ni « gone » n'est actif. */
    const aMailler = (await articlesAMailler(post.slug)).filter((s) => s !== post.slug);
    if (aMailler.length) {
      const mailles = await BlogPost.find(publicBlogFilter({ isPublished: true, slug: { $in: aMailler } }))
        .select('slug title coverImageUrl relatedProductIds')
        .lean();
      const parSlug = new Map(mailles.map((d) => [d.slug, d]));
      const enTete = aMailler.map((s) => parSlug.get(s)).filter(Boolean);
      const dejaLa = new Set(enTete.map((d) => d.slug));
      similarDocs = enTete.concat((similarDocs || []).filter((d) => !dejaLa.has(d.slug))).slice(0, 4);
    }

    const similarCoverMap = await resolveRelatedCoverMap(similarDocs || []);
    const similarPosts = (similarDocs || []).map((s) => ({
      slug: s.slug,
      title: nettoyageArticle.nettoyerTexte(s.title),
      imageUrl: buildSeoMediaUrl(s.coverImageUrl || similarCoverMap.get(String(s.slug || s._id || '')) || '', s.title),
      url: `/blog/${encodeURIComponent(s.slug)}`,
    }));

    const breadcrumbItems = [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Accueil',
        item: baseUrl ? `${baseUrl}/` : '/',
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Blog',
        item: baseUrl ? `${baseUrl}/blog` : '/blog',
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: titreArticle,
        item: canonicalUrl,
      },
    ];

    const jsonLdObj = {
      '@type': 'BlogPosting',
      headline: titreArticle,
      description: computedDesc || undefined,
      image: ogImage ? [ogImage] : undefined,
      datePublished: publishedAt ? new Date(publishedAt).toISOString() : undefined,
      dateModified: datesSeo.isoPasse(modifieLe) || undefined,
      /* Plus de « Person » fictive : l'équipe (Organization), ou la personne
         qui a réellement relu l'article (plan SEO A12). */
      author: signe.auteurJsonLd,
      publisher: {
        '@type': 'Organization',
        name: brand.NAME,
        url: baseUrl || undefined,
        logo: {
          '@type': 'ImageObject',
          url: baseUrl ? `${baseUrl}/images/logo-v2.png` : '/images/logo-v2.png',
        },
      },
      mainEntityOfPage: {
        '@type': 'WebPage',
        '@id': canonicalUrl,
      },
    };

    const faqItems = [];
    if (contentHtml) {
      const faqIdx = contentHtml.indexOf('FAQ') !== -1
        ? contentHtml.indexOf('FAQ')
        : contentHtml.indexOf('Questions fréquentes') !== -1
          ? contentHtml.indexOf('Questions fréquentes')
          : -1;
      if (faqIdx !== -1) {
        const faqSection = contentHtml.slice(faqIdx);
        const faqRegex = /<h[23][^>]*>(.*?)<\/h[23]>\s*<p>(.*?)<\/p>/gi;
        let faqMatch;
        while ((faqMatch = faqRegex.exec(faqSection)) !== null) {
          const question = stripHtml(faqMatch[1]).trim();
          const answer = stripHtml(faqMatch[2]).trim();
          if (question.endsWith('?') && question.length > 10 && answer) {
            faqItems.push({ question, answer });
          }
        }
      }
    }

    const graphItems = [
      jsonLdObj,
      {
        '@type': 'BreadcrumbList',
        itemListElement: breadcrumbItems,
      },
    ];

    if (faqItems.length >= 2) {
      graphItems.push({
        '@type': 'FAQPage',
        mainEntity: faqItems.map((f) => ({
          '@type': 'Question',
          name: f.question,
          acceptedAnswer: {
            '@type': 'Answer',
            text: f.answer,
          },
        })),
      });
    }

    const jsonLd = toSafeJsonLd({
      '@context': 'https://schema.org',
      '@graph': graphItems,
    });

    const ogArticlePublishedTime = publishedAt ? new Date(publishedAt).toISOString() : '';
    const ogArticleModifiedTime = datesSeo.isoPasse(modifieLe);

    /* Maillage interne : on enrichit avec detectedVehicleLandings (links vers
       /pieces-auto/{make}/{model} si l'article mentionne une marque/modèle).
       Les similarPosts et relatedProducts existants sont préservés. */
    let blogLinking = { detectedVehicleLandings: [] };
    try {
      const linking = await require('../services/internalLinking').getBlogPostLinkingData(post);
      blogLinking = {
        detectedVehicleLandings: linking.detectedVehicleLandings || [],
      };
    } catch (err) {
      console.error('[blog] internalLinking error :', err && err.message);
    }

    return res.render('blog/show', {
      title,
      metaDescription,
      canonicalUrl,
      ...hreflang,
      ogTitle,
      ogDescription,
      ogUrl,
      ogSiteName: brand.NAME,
      ogType,
      ogArticlePublishedTime,
      ogArticleModifiedTime,
      ogImage,
      jsonLd,
      metaRobots: post.seo && post.seo.metaRobots ? post.seo.metaRobots : res.locals.metaRobots,
      post: {
        title: titreArticle,
        slug: post.slug,
        excerpt: excerptForView,
        coverImageUrl: buildSeoMediaUrl(effectiveCoverImageUrl, post.title),
        category: post.category && post.category.slug ? { slug: post.category.slug, label: post.category.label || post.category.slug } : null,
        authorName: signe.nom,
        verification: signe.verification,
        mentionIa: signe.mentionIa,
        dateLabel: formatDateFR(publishedAt),
        readingTimeLabel: `${readingTimeMinutes} min de lecture`,
        contentHtml: contentHtml || '',
      },
      relatedProducts: relatedView,
      similarPosts,
      blogLinking,
      /* Lien de fin d'article vers la page catégorie de la famille (audit
         SEO du 11/11/2026, problème 8). */
      lienFamille: pagesFamilles.lienFamillePourArticle({
        categorie: post.category && post.category.slug,
        titre: titreArticle,
      }, 'fr'),
    });
  })().catch((err) => {
    console.error(err);
    return res.status(500).render('errors/500', { title: `Erreur - ${brand.NAME}` });
  });
}

module.exports = {
  getBlogIndex,
  getBlogPost,
  /* Exposé pour les tests : le temps de lecture est recalculé, jamais lu. */
  _pourTests: { tempsDeLecture, estimateReadingTimeMinutes },
};
