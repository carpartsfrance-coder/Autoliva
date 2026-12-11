const mongoose = require('mongoose');

const Product = require('../models/Product');
const Category = require('../models/Category');
const BlogPost = require('../models/BlogPost');
const InfoBlock = require('../models/InfoBlock');
const { renderInfoBlockHtml } = require('../services/infoBlockContent');
const demoProducts = require('../demoProducts');
const sanitizeHtml = require('sanitize-html');
const { markdownToHtml } = require('../services/blogContent');
const productOptions = require('../services/productOptions');
const titreSeo = require('../services/titreSeo');
const { rankProducts, sortRankedProducts } = require('../services/search');
const brand = require('../config/brand');
const { idOrganisation } = require('../services/organisationSchema');

/* Port annoncé dans le JSON-LD des fiches : 3 requêtes (catégories, classes
   d'expédition) par calcul, et les robots lisent des milliers de fiches
   d'affilée. Gardé 10 min par (pays, service, classe, catégorie) : un tarif
   changé dans l'admin rejoint le balisage au plus 10 min après ; le panier,
   lui, recalcule toujours. */
const PORT_JSONLD_TTL_MS = 10 * 60 * 1000;
const cachePortJsonLd = new Map();
const {
  buildProductPublicPath,
  buildProductPublicUrl,
  getPublicBaseUrlFromReq,
} = require('../services/productPublic');
const { buildHreflangSet, listeHreflang, t, redirectionFrGardantLaLangue } = require('../services/i18n');
const langues = require('../config/langues');
const politiqueAnglais = require('../services/politiqueAnglais');

/* Pays de livraison supposé d'une page traduite : sert au port affiché sur la
   fiche (« Versand nach Deutschland », « Delivery to the UK ») et au JSON-LD.
   Le français n'en a pas : la fiche française annonce la France. */
const PAYS_DE_LA_LANGUE = { de: 'DE', en: 'GB' };
const productI18n = require('../services/productI18n');
const blogI18n = require('../services/blogI18n');
const categoryI18n = require('../services/categoryI18n');
const { buildSeoMediaUrl } = require('../services/mediaStorage');
const { sanitizeBrandLeak } = require('../services/brandSanitizer');
const claimFilter = require('../services/claimFilter');
const { blocsReconditionnement, etatDepuisTexte, estPieceNeuve } = require('../services/etatPiece');
const { promesseLivraisonJours } = require('../services/fluxMerchant');
const scalapay = require('../services/scalapay');
const produitsDisparus = require('../services/produitsDisparus');
const { avecRequete } = require('../services/redirection');
const seoIndexPolicy = require('../services/seoIndexPolicy');
const productReviews = require('../services/productReviews');

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toNumberOrNull(value) {
  if (typeof value !== 'string') return null;
  if (!value.trim()) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

function parseNumberFromLooseString(value) {
  if (typeof value !== 'string') return null;

  const cleaned = value
    .replace(/[\s\u00A0]/g, '')
    .replace(/[^\d,.-]/g, '');

  if (!cleaned) return null;

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  let normalized = cleaned;

  if (hasComma && hasDot) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    normalized = cleaned.replace(',', '.');
  }

  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

function parseLegacyPriceCents(product) {
  if (Number.isFinite(product.priceCents)) return product.priceCents;
  if (typeof product.priceCents === 'string') {
    const parsed = parseNumberFromLooseString(product.priceCents);
    if (parsed !== null) {
      if (parsed >= 50000) return Math.round(parsed);
      return Math.round(parsed * 100);
    }
  }

  const legacy =
    product.price ??
    product.priceEuro ??
    product.priceEuros ??
    product.prix ??
    null;

  if (typeof legacy === 'number' && Number.isFinite(legacy)) {
    if (legacy >= 50000) return Math.round(legacy);
    return Math.round(legacy * 100);
  }

  if (typeof legacy === 'string') {
    const parsed = parseNumberFromLooseString(legacy);
    if (parsed === null) return 0;
    if (parsed >= 50000) return Math.round(parsed);
    return Math.round(parsed * 100);
  }

  return 0;
}

function slugifyLoose(value) {
  if (typeof value !== 'string') return '';
  const input = value.trim();
  if (!input) return '';
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Valeur d'une caractéristique de la fiche par son libellé (« État », « etat »…). */
function valeurSpec(specs, ...labels) {
  const targets = new Set(labels.map((label) => slugifyLoose(label)).filter(Boolean));
  for (const spec of Array.isArray(specs) ? specs : []) {
    const key = slugifyLoose(spec && spec.label ? spec.label : '');
    if (!key || !targets.has(key)) continue;
    return typeof spec.value === 'string' ? spec.value.trim() : '';
  }
  return '';
}

function normalizeFaqItem(faq) {
  const question = typeof faq.question === 'string' ? faq.question.trim() : '';
  const answer = typeof faq.answer === 'string' ? faq.answer.trim() : '';

  if (slugifyLoose(question) === 'que-signifie-echange-standard') {
    return {
      question,
      answer: "L'échange standard signifie que vous recevez un pont arrière reconditionné et testé, prêt à monter. Aucune caution n'est demandée à la commande — vous payez uniquement le prix affiché. Après montage, vous avez 30 jours pour nous retourner votre ancienne pièce. Il suffit de nous contacter : nous organisons la récupération gratuitement, soit par chauffeur à votre adresse (ou celle de votre garagiste), soit via un point relais selon le poids de la pièce. En cas de non-retour de l'ancienne pièce dans les 30 jours, la consigne sera facturée.",
    };
  }

  return { question, answer };
}

function normalizeProduct(product) {
  if (!product) return product;

  let stockQty = null;
  if (Number.isFinite(product.stockQty)) {
    stockQty = product.stockQty;
  } else if (typeof product.stockQty === 'string') {
    const trimmed = product.stockQty.trim();
    if (trimmed) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n >= 0) {
        stockQty = Math.floor(n);
      }
    }
  }

  const inStock =
    stockQty !== null
      ? stockQty > 0
      :
    product.inStock === false ||
    product.inStock === 'false' ||
    product.inStock === 0 ||
    product.inStock === '0'
      ? false
      : true;

  const rawConsigne = product.consigne && typeof product.consigne === 'object'
    ? product.consigne
    : {};
  const consigneEnabled = rawConsigne.enabled === true;
  const consigneAmountCents = Number.isFinite(rawConsigne.amountCents) && rawConsigne.amountCents >= 0
    ? Math.floor(rawConsigne.amountCents)
    : 0;
  const consigneDelayDays = Number.isFinite(rawConsigne.delayDays) && rawConsigne.delayDays >= 0
    ? Math.floor(rawConsigne.delayDays)
    : 30;

  const compareAtPriceCents =
    Number.isFinite(product.compareAtPriceCents) && product.compareAtPriceCents >= 0
      ? product.compareAtPriceCents
      : null;

  const badges =
    product.badges && typeof product.badges === 'object'
      ? {
          topLeft: typeof product.badges.topLeft === 'string' ? product.badges.topLeft.trim() : '',
          condition: typeof product.badges.condition === 'string' ? product.badges.condition.trim() : '',
          // Badges texte libres — sinon perdus à l'affichage de la fiche.
          cards: Array.isArray(product.badges.cards)
            ? product.badges.cards.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 4)
            : [],
        }
      : { topLeft: '', condition: '', cards: [] };

  const galleryUrls = Array.isArray(product.galleryUrls)
    ? product.galleryUrls.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
    : [];

  const keyPoints = Array.isArray(product.keyPoints)
    ? product.keyPoints.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
    : [];

  const specs = Array.isArray(product.specs)
    ? product.specs
        .filter((s) => s && (s.label || s.value))
        .map((s) => ({
          label: typeof s.label === 'string' ? s.label.trim() : '',
          value: typeof s.value === 'string' ? s.value.trim() : '',
        }))
        .filter((s) => s.label && s.value)
    : [];

  const reconditioningSteps = Array.isArray(product.reconditioningSteps)
    ? product.reconditioningSteps
        .filter((s) => s && (s.title || s.description))
        .map((s) => ({
          title: typeof s.title === 'string' ? s.title.trim() : '',
          description: typeof s.description === 'string' ? s.description.trim() : '',
        }))
        .filter((s) => s.title && s.description)
    : [];

  const compatibility = Array.isArray(product.compatibility)
    ? product.compatibility
        .filter((c) => c && (c.make || c.model || c.years || c.engine))
        .map((c) => ({
          make: typeof c.make === 'string' ? c.make.trim() : '',
          model: typeof c.model === 'string' ? c.model.trim() : '',
          years: typeof c.years === 'string' ? c.years.trim() : '',
          engine: typeof c.engine === 'string' ? c.engine.trim() : '',
          kw: Number(c.kw) > 0 ? Number(c.kw) : 0,
          ch: Number(c.ch) > 0 ? Number(c.ch) : 0,
        }))
        .filter((c) => c.make || c.model || c.years || c.engine)
    : [];

  const faqs = Array.isArray(product.faqs)
    ? product.faqs
        .filter((f) => f && (f.question || f.answer))
        .map((f) => normalizeFaqItem(f))
        .filter((f) => f.question && f.answer)
    : [];

  const media =
    product.media && typeof product.media === 'object'
      ? {
          videoUrl: typeof product.media.videoUrl === 'string' ? product.media.videoUrl.trim() : '',
        }
      : { videoUrl: '' };

  const shippingDelayText = typeof product.shippingDelayText === 'string'
    ? product.shippingDelayText.trim()
    : '';

  /* Promesse de livraison de la famille (mécatroniques : 4 jours ouvrés) —
     lue sur le nom et la catégorie FRANÇAIS, normalizeProduct passant avant le
     calque allemand. Elle remplace à l'affichage le délai écrit sur la fiche,
     et le flux Merchant répartit les mêmes jours entre préparation et
     transport : la page et Google annoncent le même total. */
  const deliveryPromiseDays = promesseLivraisonJours(product) || 0;

  const compatibleReferences = Array.isArray(product.compatibleReferences)
    ? product.compatibleReferences
        .filter((v) => typeof v === 'string')
        .map((v) => v.trim())
        .filter(Boolean)
    : [];

  const rawSections = product.sections && typeof product.sections === 'object' ? product.sections : {};
  const sections = {
    showKeyPoints: rawSections.showKeyPoints !== false,
    showSpecs: rawSections.showSpecs !== false,
    showReconditioning: rawSections.showReconditioning !== false,
    showCompatibility: rawSections.showCompatibility !== false,
    showFaq: rawSections.showFaq !== false,
    showVideo: rawSections.showVideo !== false,
    showSupportBox: rawSections.showSupportBox !== false,
    showRelatedProducts: rawSections.showRelatedProducts !== false,
  };

  return {
    ...product,
    inStock,
    stockQty,
    shippingDelayText,
    deliveryPromiseDays,
    compatibleReferences,
    priceCents: parseLegacyPriceCents(product),
    consigne: {
      enabled: consigneEnabled,
      amountCents: consigneAmountCents,
      delayDays: consigneDelayDays,
      // Indispensable pour la fiche produit : sans ça, « Encaisser la caution »
      // était perdu à l'affichage → la page montrait « Sans caution » à tort.
      chargeUpfront: rawConsigne.chargeUpfront === true,
    },
    compareAtPriceCents,
    badges,
    galleryUrls,
    shortDescription: typeof product.shortDescription === 'string' ? sanitizeBrandLeak(product.shortDescription.trim()) : '',
    description: typeof product.description === 'string' ? sanitizeBrandLeak(product.description.trim()) : '',
    keyPoints,
    specs,
    reconditioningSteps,
    compatibility,
    faqs,
    relatedBlogPostIds: Array.isArray(product.relatedBlogPostIds)
      ? product.relatedBlogPostIds.map((id) => String(id))
      : [],
    media,
    sections,
  };
}

// Charge les blocs d'information ACTIFS attachés au produit, rend leur contenu
// markdown en HTML, et les regroupe par position d'affichage (dans l'ordre du
// produit). Une modif du bloc se répercute partout (chargé à la volée).
const INFO_BLOCK_EMPTY_GROUPS = { description_end: [], after_inclusions: [], dedicated_tab: [] };

async function loadInfoBlocksByPosition(product) {
  const grouped = { description_end: [], after_inclusions: [], dedicated_tab: [] };
  const ids = Array.isArray(product && product.infoBlockIds) ? product.infoBlockIds : [];
  const validIds = ids
    .map((id) => (id == null ? '' : String(id)))
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (!validIds.length) return grouped;

  const docs = await InfoBlock.find({ _id: { $in: validIds }, isActive: true })
    .select('_id title content position')
    .lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));

  for (const id of validIds) {
    const d = byId.get(String(id));
    if (!d) continue;
    const pos = grouped[d.position] ? d.position : 'description_end';
    grouped[pos].push({
      id: String(d._id),
      title: typeof d.title === 'string' ? d.title.trim() : '',
      html: renderInfoBlockHtml(typeof d.content === 'string' ? d.content : ''),
    });
  }
  return grouped;
}

function truncateText(value, max) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return '';
  if (!Number.isFinite(max) || max <= 0) return input;
  if (input.length <= max) return input;
  return `${input.slice(0, Math.max(0, max - 1)).trim()}…`;
}

function normalizeMetaText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function stripHtml(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/<[^>]*>/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function stripMarkdown(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/^\s*\d+[).]\s+/gm, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normalizeImportedText(value) {
  if (typeof value !== 'string') return '';
  let out = value;
  if (out.includes('\\n')) {
    out = out.replace(/\\n/g, '\n');
  }
  out = out.replace(/\r\n?/g, '\n');
  out = out.replace(/^\s*•\s+/gm, '- ');
  return out;
}

function looksLikeHtml(value) {
  const input = typeof value === 'string' ? value : '';
  return /<\/?[a-z][\s\S]*>/i.test(input);
}

function toPlainText(value) {
  const normalized = normalizeImportedText(typeof value === 'string' ? value : '');
  const noHtml = stripHtml(normalized);
  return stripMarkdown(noHtml);
}

function estimateReadingTimeMinutes(text) {
  const plain = stripMarkdown(stripHtml(text));
  if (!plain) return 0;
  const words = plain.split(/\s+/).filter(Boolean).length;
  const minutes = words / 190;
  const rounded = Math.max(1, Math.round(minutes));
  return Math.min(120, rounded);
}

function formatDateFRShort(value) {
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

async function getProductBySlug(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const raw = typeof req.params.slug === 'string' ? req.params.slug.trim() : '';
    const slug = slugifyLoose(raw);

    if (!slug) {
      return res.redirect(301, '/produits');
    }

    if (!dbConnected) {
      const demoHit = (Array.isArray(demoProducts) ? demoProducts : [])
        .find((p) => p && typeof p.slug === 'string' && slugifyLoose(p.slug) === slug);
      if (demoHit && demoHit._id) {
        req.params.id = String(demoHit._id);
        return getProduct(req, res, next);
      }
      return res.status(404).render('errors/404', {
        title: t(req.lang || 'fr', 'error.404.title'),
      });
    }

    /* Slug EXACT d'abord : 75 fiches Dekram portent un double tiret
       (« boite-vitesses-ford-kuga-2-0--19060 », nom d'origine sans code
       boîte). slugifyLoose le ramène à un tiret, la recherche échouait, et la
       fiche — publiée, présente au sitemap — partait en 301 vers la recherche
       (noindex). Invisible aux clients comme à Google (contrôle du 25/09/2026). */
    const hit = (raw !== slug ? await Product.findOne({ slug: raw }).select('_id').lean() : null)
      || await Product.findOne({ slug }).select('_id').lean();
    if (!hit || !hit._id) {
      // Aucun produit pour ce slug. Si le paramètre est un ObjectId valide
      // (cas d'un produit sans slug : son URL canonique retombe sur l'id),
      // on tente une résolution par _id pour que la fiche reste accessible
      // (ex. bouton « Voir en ligne » de l'admin) plutôt que d'envoyer vers
      // la recherche.
      if (mongoose.Types.ObjectId.isValid(raw)) {
        const byId = await Product.findById(raw).select('_id').lean();
        if (byId && byId._id) {
          req.params.id = String(byId._id);
          return getProduct(req, res, next);
        }
      }
      /* Slug renommé : l'ancienne adresse part en 301 vers la nouvelle.
         slugHistory garde la trace des slugs qu'une fiche a portés (27/11/2026 :
         retrait des noms de fournisseurs des URLs). Sans ça le renommage envoie
         la page vers la recherche, noindex : Google perd la page et le client
         voit une liste au lieu de sa pièce. La chaîne de requête suit, pour que
         le gclid d'un clic Ads arrive jusqu'à la fiche. */
      const candidats = raw !== slug ? [raw, slug] : [slug];
      const renommee = await Product.findOne({ slugHistory: { $in: candidats } })
        .select('_id slug name').lean();
      if (renommee && renommee._id) {
        return res.redirect(301, avecRequete(req, buildProductPublicPath(renommee)));
      }
      /* Fiche disparue (plan de reprise SEO du 14/09/2026, action A4.8) :
         /product/wc-NNNN retrouve sa fiche par le SKU, et les 19 slugs morts
         qui recevaient encore du trafic — dont 16 pages d'arrivée Ads — vont
         vers leur fiche de remplacement plutôt que vers la recherche (noindex).
         La chaîne de requête suit : le gclid d'un clic Ads arrive jusqu'à la
         fiche. Tout autre slug garde le repli ci-dessous jusqu'à la fin du
         changement d'adresse (31/10). */
      const cible = await produitsDisparus.redirectionPourSlugInconnu(slug);
      if (cible) {
        return res.redirect(301, avecRequete(req, cible));
      }
      /* Repli : la recherche. La requête suit aussi, sinon un clic Ads sur un
         slug mort perdait son attribution avant même d'atteindre la liste. */
      return res.redirect(301, avecRequete(req, `/produits?q=${encodeURIComponent(raw)}`));
    }

    req.params.id = String(hit._id);
    return getProduct(req, res, next);
  } catch (err) {
    return next(err);
  }
}

function sanitizeProductHtml(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';

  return sanitizeHtml(raw, {
    allowedTags: [
      'p', 'br', 'hr',
      'strong', 'b', 'em', 'i', 'u',
      'ul', 'ol', 'li',
      'h2', 'h3', 'h4',
      'blockquote',
      'a',
      'img',
      'table', 'thead', 'tbody', 'tr', 'th', 'td',
      'span',
    ],
    allowedAttributes: {
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'title', 'loading'],
      span: ['class'],
      th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { rel: 'nofollow noopener', target: '_blank' }),
    },
    disallowedTagsMode: 'discard',
    allowVulnerableTags: false,
  });
}

function resolveAbsoluteUrl(req, rawUrl) {
  const input = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!input) return '';
  if (/^https?:\/\//i.test(input)) return input;

  const base = getPublicBaseUrlFromReq(req);
  if (!base) return input;
  if (input.startsWith('/')) return `${base}${input}`;
  return `${base}/${input}`;
}

function formatDateIso(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function extractWarrantyYearsFromText(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return null;

  const normalized = input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const match = normalized.match(/(\d+(?:[.,]\d+)?)\s*(an|ans|annee|annees)/);
  if (!match) return null;

  const parsed = Number(String(match[1]).replace(',', '.'));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

/* La lecture du badge d'état est partagée avec les flux Google Merchant
   (services/etatPiece) : Merchant compare l'état du flux à celui de la page. */
const SCHEMA_CONDITION = {
  refurbished: 'https://schema.org/RefurbishedCondition',
  new: 'https://schema.org/NewCondition',
  used: 'https://schema.org/UsedCondition',
};

function mapSchemaCondition(value) {
  return SCHEMA_CONDITION[etatDepuisTexte(value)] || '';
}

async function listProducts(req, res, next) {
  try {
    // Délègue toute la logique de listing au service partagé. Lazy require pour
    // éviter le cycle (le service utilise lui-même les helpers de ce fichier).
    const { prepareProductListingData } = require('../services/productListingService');

    // Véhicule persistant : mémorise / efface le véhicule choisi en session,
    // afin que tout le site filtre automatiquement sur ce qui rentre.
    if (req.session) {
      if (req.query.vehicleClear === '1' || req.query.vehicleClear === 'true') {
        delete req.session.vehicle;
      } else if (typeof req.query.vehicleMake === 'string') {
        // Le filtre/sélecteur a été soumis (param présent) → on reflète le choix.
        // Marque vide = l'utilisateur a retiré le véhicule → on oublie la session.
        const mk = req.query.vehicleMake.trim();
        if (mk) {
          req.session.vehicle = {
            make: mk,
            model: typeof req.query.vehicleModel === 'string' ? req.query.vehicleModel.trim() : '',
            engine: typeof req.query.vehicleEngine === 'string' ? req.query.vehicleEngine.trim() : '',
          };
        } else {
          delete req.session.vehicle;
        }
      }
    }

    const data = await prepareProductListingData(req, {});

    // Listing allemand : on localise chaque CARTE (nom DE) et on pointe vers
    // l'URL allemande de la fiche. Les libellés d'UI sont traduits via t()
    // dans la vue (lang-aware). basePath en /de pour garder filtres/pagination
    // dans la langue.
    const langCalque = productI18n.isSupportedLang(req.lang) ? req.lang : null;
    if (langCalque) {
      data.products = (data.products || []).map((p) => {
        const lp = productI18n.localizeProduct(p, langCalque);
        lp.publicPath = langues.prefixe(langCalque) + '/produits/' + encodeURIComponent(productI18n.localizedSlug(p, langCalque)) + '-' + p._id;
        return lp;
      });
    }

    return res.render('products/index', {
      ...data,
      basePath: langCalque ? langues.prefixe(langCalque) + '/produits' : '/produits', // pour buildUrl côté template
    });
  } catch (err) {
    return next(err);
  }
}

// Endpoint léger pour le sélecteur de véhicule (marques → modèles → motorisations).
let _vehicleTreeCache = null;
let _vehicleTreeCacheAt = 0;
async function getVehicleTreeApi(req, res) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { getVehicleTree } = require('../services/productListingService');
    const fresh = !_vehicleTreeCache || (Date.now() - _vehicleTreeCacheAt) > 5 * 60 * 1000;
    if (fresh) {
      _vehicleTreeCache = await getVehicleTree(dbConnected);
      _vehicleTreeCacheAt = Date.now();
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.json(_vehicleTreeCache);
  } catch (err) {
    return res.status(500).json({ makes: [], modelsByMake: {}, enginesByMakeModel: {} });
  }
}


async function getProduct(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const errorMessage = req.session && req.session.cartError ? req.session.cartError : null;
    const rawParam = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    const id = rawParam.includes('-') ? rawParam.split('-').pop() : rawParam;

    let product = null;

    if (dbConnected) {
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(404).render('errors/404', {
          title: t(req.lang || 'fr', 'error.404.title'),
        });
      }

      product = await Product.findById(id).lean();

      product = normalizeProduct(product);

      if (!product) {
        product =
          demoProducts.find((p) => String(p._id) === String(id)) || null;
        product = normalizeProduct(product);
      }
    } else {
      product = demoProducts.find((p) => String(p._id) === String(id)) || null;
      product = normalizeProduct(product);

      if (!product) {
        if (req.session) delete req.session.cartError;
        const _baseUrl = getPublicBaseUrlFromReq(req);
        const _pathWithoutLang = res.locals.currentPathWithoutLang || req.path;
        const _hreflang = buildHreflangSet(_baseUrl, _pathWithoutLang);
        return res.render('products/show', {
          title: `Produit - ${brand.NAME}`,
          ..._hreflang,
          dbConnected,
          returnTo: req.originalUrl,
          errorMessage,
          product: null,
          relatedProducts: [],
        });
      }
    }

    if (!product) {
      return res.status(404).render('errors/404', {
        title: t(req.lang || 'fr', 'error.404.title'),
      });
    }

    /* Politique d'indexation, famille « products » (plan de reprise SEO du
       14/09/2026, actions A5.7 et A14) : décidée ICI, sur l'_id, le SKU et le
       choix fait dans l'admin — seul le contrôleur les connaît une fois le
       slug résolu. Avant le calque allemand, qui remplace seo. La fiche reste
       en ligne, en vente et dans les flux Merchant ; la page allemande d'une
       fiche retirée sort aussi. SEO_PRUNE sans « products » : rien ne change. */
    seoIndexPolicy.appliquerProduit(res, product);

    // Blocs d'information attachés (rendus markdown → HTML, groupés par position).
    product.infoBlocksByPosition = dbConnected
      ? await loadInfoBlocksByPosition(product)
      : INFO_BLOCK_EMPTY_GROUPS;

    // ─── Localisation (DE) : l'allemand est un CALQUE sur la fiche FR ─────────
    // req.lang est posé par le middleware i18n d'après le préfixe /de/. Tant
    // qu'une fiche n'a pas de traduction publiée (translatedAt), on 301 vers la
    // fiche FR → jamais de page à moitié traduite indexée (leçon du /en).
    const pageLang = productI18n.isSupportedLang(req.lang) ? req.lang : 'fr';
    const isLocalized = pageLang !== 'fr';
    /* Nom FRANÇAIS de la catégorie, gardé pour le port affiché plus bas : la
       classe d'expédition d'une catégorie se retrouve par Category.name
       (français). Avec le nom traduit (« Getriebe »), elle n'était plus
       trouvée et la fiche allemande annonçait le tarif de la classe par
       défaut, plus bas que le port encaissé au paiement. */
    const categorieFr = product.category;
    /* Blocs « pièce reconditionnée » (comparatif, échange standard, atelier) :
       lus sur l'état FRANÇAIS, avant la traduction, pour que la fiche allemande
       ou anglaise affiche les mêmes que la française (blocsReconditionnement). */
    const blocsReconditionnes = blocsReconditionnement({
      categorie: categorieFr,
      badgeEtat: product.badges && product.badges.condition,
      etat: valeurSpec(product.specs, 'état', 'etat'),
    });
    if (isLocalized) {
      if (!productI18n.isTranslated(product, pageLang)) {
        if (req.session) delete req.session.cartError;
        /* → fiche FR, sans perdre l'allemand : le catalogue /de liste aussi les
           fiches non traduites, et ce 301 renvoyait le visiteur sur une page
           française dont le GET remettait la session en « fr ». */
        return res.redirect(301, avecRequete(req, redirectionFrGardantLaLangue(req, buildProductPublicPath(product))));
      }
      /* Traduction anglaise non relue : servie, jamais indexée. */
      politiqueAnglais.appliquerContenu(req, res, product.localizations && product.localizations[pageLang]);
      product = productI18n.localizeProduct(product, pageLang); // calque non destructif
      /* La catégorie n'est PAS un champ traduisible de la fiche : elle est
         recopiée en clair sur le produit. Les 67 catégories, elles, sont
         traduites dans Category.localizations.de — on rapproche les deux ici,
         sinon « Typ » et le fil d'Ariane restaient en français sous un titre
         allemand. */
      product.category = await categoryI18n.traduire(product.category, pageLang);
      // Pas de fuite de contenu FR : les blocs info ne sont pas (encore) traduits.
      product.infoBlocksByPosition = INFO_BLOCK_EMPTY_GROUPS;
    }

    /* ─── Allégations non prouvées (plan SEO du 14/09/2026, action A3 e) ─────
       La description revient à l'écran : avec elle, « usine certifiée ISO 9001 »,
       « dans notre atelier », « 3× sans frais »… que personne n'a prouvés
       (décision 4 en attente). Filtrés ICI, à l'affichage, sur tout texte de la
       fiche qui finit dans la page — description, description courte (meta et
       JSON-LD), badges, FAQ — dans la langue servie. Rien n'est réécrit en base.
       Le filtre passe après le calque allemand pour couvrir ce qui est affiché ;
       sanitizeBrandLeak (ancien nom de marque) est indépendant et déjà appliqué
       par normalizeProduct. */
    const allegations = claimFilter.contexteFiche(product, { scalapayActif: scalapay.estActif() });
    product = claimFilter.filtrerFiche(product, allegations);
    /* Bloc « Description » : français seulement, jamais pour les copies
       distrimotor (DM-) ni pour les 264 fiches Alibaba (décision 4), coupé
       d'un coup par SHOW_PRODUCT_DESCRIPTION=off. */
    const motifSansDescription = claimFilter.motifDescriptionMasquee(product, { lang: pageLang });
    /* DM / Alibaba : leur texte ne sert pas non plus de repli à la meta
       description ni au JSON-LD — sinon la copie ressortait par la bande. */
    const descriptionInterdite = !!claimFilter.familleADescriptionMasquee(product);

    // On ne redirige vers l'URL canonique /product/<slug>/ QUE si le produit a
    // un vrai slug ET qu'on est en FR. Sans slug, cette canonique retomberait
    // sur un slug qui ne résout pas → on rend la fiche en place. En DE, l'URL
    // canonique est /de/produits/... (posée juste après), donc pas de redirect.
    const hasRealSlug = !!(product && typeof product.slug === 'string' && product.slug.trim());
    const canonicalPath = buildProductPublicPath(product);
    const requestedPath = `${req.baseUrl || ''}${req.path || ''}`;
    if (!isLocalized && hasRealSlug && canonicalPath && requestedPath && canonicalPath !== requestedPath) {
      /* La requête suit : ce 301 est celui qu'emprunte une fiche atteinte par
         son _id (lien d'admin, ancienne annonce) ou par une graphie de slug
         voisine. Sans ça le gclid tombait ici, à un saut de la fiche. */
      return res.redirect(301, avecRequete(req, canonicalPath));
    }

    /* En allemand, l'URL porte l'_id : n'IMPORTE quel slug devant lui renvoyait
       200. Une fiche était donc accessible sous une infinité d'adresses — et
       depuis qu'on a corrigé 337 slugs, les anciennes continuaient de servir la
       page au lieu de pointer vers la nouvelle. On renvoie vers l'adresse
       canonique, celle que déclare déjà la balise. */
    if (isLocalized && product._localizedSlug) {
      const attendu = `${langues.prefixe(pageLang)}/produits/${encodeURIComponent(product._localizedSlug)}-${id}`;
      const demande = `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '');
      if (demande && demande !== attendu) {
        return res.redirect(301, avecRequete(req, attendu));
      }
    }

    const canonicalUrl = isLocalized
      ? `${getPublicBaseUrlFromReq(req)}${langues.prefixe(pageLang)}/produits/${encodeURIComponent(product._localizedSlug || product.slug || id)}-${id}`
      : buildProductPublicUrl(product, { req });
    const brandText = typeof product.brand === 'string' ? product.brand.trim() : '';
    const skuText = typeof product.sku === 'string' ? product.sku.trim() : '';
    const compatibleReferences = Array.isArray(product.compatibleReferences)
      ? product.compatibleReferences
          .filter((v) => typeof v === 'string' && v.trim())
          .map((v) => v.trim())
      : [];

    const firstCompat = Array.isArray(product.compatibility)
      ? product.compatibility.find((c) => c && (c.make || c.model || c.engine))
      : null;
    const compatText = firstCompat
      ? [firstCompat.make, firstCompat.model, firstCompat.engine].filter(Boolean).join(' ')
      : '';
    const findSpecValue = (...labels) => valeurSpec(product.specs, ...labels);

    /* sanitizeBrandLeak : si l'override DB contient encore "CarParts France"
       (rebranding partiel), on remplace par brand.NAME courant. */
    const titleOverride = product.seo && typeof product.seo.metaTitle === 'string'
      ? sanitizeBrandLeak(product.seo.metaTitle.trim())
      : '';

    /* Title SEO : 60 caractères au plus, sans « … », la référence jamais
       coupée (audit SEO du 11/11/2026, services/titreSeo.js). On tente
       d'abord les versions complètes avec la marque du véhicule et la SKU ;
       sinon le nom seul, raccourci entre deux mots. « | Autoliva » n'est
       gardé que s'il ne coûte rien au texte. */
    const SUFFIXE_MARQUE = ` | ${brand.NAME}`;
    /* Ce que le client tape dans Google : la référence fabricant, la première
       référence compatible, le code boîte ou moteur. Jamais coupés. */
    const identifiantsAProteger = [
      findSpecValue('référence fabricant', 'reference fabricant', 'référence oe', 'reference oe', 'code boîte', 'code boite', 'code moteur'),
      compatibleReferences[0] || '',
    ].filter(Boolean);
    function titreDepuisNom(name, brandTxt, skuTxt) {
      const nom = String(name || '').trim();
      const variantes = [
        `${nom}${brandTxt ? ` - ${brandTxt}` : ''}${skuTxt ? ` (${res.locals.lang === 'en' ? 'Ref' : 'Réf'} ${skuTxt})` : ''}${SUFFIXE_MARQUE}`,
        `${nom}${brandTxt ? ` - ${brandTxt}` : ''}${SUFFIXE_MARQUE}`,
      ];
      for (const v of variantes) {
        if (v.length <= titreSeo.TITRE_MAX) return v;
      }
      return titreSeo.ajusterTitre(nom, { suffixe: SUFFIXE_MARQUE, modeSuffixe: 'facultatif', proteger: identifiantsAProteger });
    }
    /* Un title saisi en base (seo.metaTitle) est réajusté de la même façon :
       la marque y est ajoutée si elle tient, retirée s'il faut couper. */
    function titreDepuisSaisie(saisi) {
      const { texte } = titreSeo.separerSuffixe(saisi, brand.NAME);
      return titreSeo.ajusterTitre(texte, { suffixe: SUFFIXE_MARQUE, modeSuffixe: 'facultatif', proteger: identifiantsAProteger });
    }
    const seoTitle = titleOverride
      ? titreDepuisSaisie(titleOverride)
      : titreDepuisNom(product.name, brandText, skuText);

    const descriptionOverride = product.seo && typeof product.seo.metaDescription === 'string'
      ? sanitizeBrandLeak(product.seo.metaDescription.trim())
      : '';
    const descriptionPourMeta = descriptionInterdite ? '' : product.description;
    const baseDesc = product.shortDescription || descriptionPourMeta || '';
    const baseDescPlain = toPlainText(baseDesc);
    const refsText = compatibleReferences.length ? compatibleReferences.slice(0, 6).join(', ') : '';
    const autoDesc = `Pièce auto ${product.name}${skuText ? ` (réf ${skuText})` : ''}${refsText ? ` (références compatibles ${refsText})` : ''}${compatText ? ` compatible ${compatText}` : ''}. Paiement sécurisé.`;
    const metaDescription = truncateText(normalizeMetaText(toPlainText(descriptionOverride) || baseDescPlain || autoDesc), 160);

    const images = [];
    if (product.imageUrl) images.push(buildSeoMediaUrl(product.imageUrl, product.name));
    if (Array.isArray(product.galleryUrls)) {
      for (const u of product.galleryUrls) {
        if (typeof u === 'string' && u.trim()) images.push(buildSeoMediaUrl(u.trim(), product.name));
      }
    }
    const mainImage = images.find(Boolean) || '';
    const ogImage = resolveAbsoluteUrl(req, mainImage);

    const price = Number.isFinite(product.priceCents) ? (product.priceCents / 100).toFixed(2) : undefined;
    const descriptionForSchema = normalizeMetaText(metaDescription || toPlainText(product.shortDescription || descriptionPourMeta || autoDesc));
    const schemaBrandName = brandText || (firstCompat && typeof firstCompat.make === 'string' ? firstCompat.make.trim() : '');
    const conditionText = findSpecValue('état', 'etat') || (product.badges && product.badges.condition ? String(product.badges.condition).trim() : '');
    const schemaCondition = mapSchemaCondition(conditionText);
    /* Même état affiché, lu pour la pastille « 40 à 60 % moins cher que le
       neuf » de la vue : une pièce neuve ne la porte pas. */
    const pieceNeuve = estPieceNeuve(conditionText);
    const warrantyText = findSpecValue('garantie') || (product.badges && product.badges.topLeft ? String(product.badges.topLeft).trim() : '');
    const warrantyYears = extractWarrantyYearsFromText(warrantyText);
    /* La fiche affiche la garantie en MOIS quand warranty.months est saisi
       (show.ejs) : c'est cette durée que le JSON-LD doit reprendre, pas une
       durée devinée dans un libellé (« 2 ans » d'un badge générique). */
    const garantieMois = (product.warranty && Number(product.warranty.months) > 0) ? Math.round(Number(product.warranty.months)) : 0;
    const priceValidUntil = formatDateIso(new Date(Date.now() + (30 * 24 * 60 * 60 * 1000)));

    /* Compatibilité véhicule pour les rich results.
     *
     * Historiquement on émettait isAccessoryOrSparePartFor: [Vehicle, ...] mais
     * Vehicle hérite de Product dans Schema.org, donc le validator Google
     * exige sur CHAQUE entrée : name + (aggregateRating | offers | review).
     * Même avec `name`, l'exigence offers/rating/review reste impossible à
     * satisfaire proprement (on n'a ni prix, ni avis, ni offer pour un véhicule
     * compatible). Cela générait 1099–1154 erreurs structured data.
     *
     * Décision : on n'émet plus isAccessoryOrSparePartFor dans le JSON-LD.
     * La compatibilité véhicule reste visible pour les utilisateurs (section
     * "Compatible avec" sur la page produit) et exposée à Google via :
     *   - description du produit (mentionne les véhicules)
     *   - additionalProperty: "Référence compatible" (OEM refs)
     *   - le contenu HTML structuré de la page elle-même
     * Google extrait ces signaux sans avoir besoin du markup formel et n'a
     * plus de raison de flagger d'erreur. */
    const fitsVehicles = [];

    /* additionalProperty enrichi : on combine les références OEM compatibles
     * (signal SEO clé pour les pièces auto) avec les caractéristiques
     * commerciales tirées des specs/specs section. Google accepte plusieurs
     * PropertyValue et les affiche dans les rich results de la fiche produit. */
    const enrichedAdditionalProperties = [];
    // Code moteur (ex: CLHA) : identifiant n°1 recherché par les garagistes.
    const engineCode = typeof product.engineCode === 'string' ? product.engineCode.trim() : '';
    if (engineCode) {
      enrichedAdditionalProperties.push({ '@type': 'PropertyValue', name: 'Code moteur', value: engineCode });
    }
    if (compatibleReferences.length) {
      compatibleReferences.forEach((r) => {
        enrichedAdditionalProperties.push({ '@type': 'PropertyValue', name: t(pageLang, 'product.jsonldCompatRef'), value: r });
      });
    }
    if (garantieMois) {
      enrichedAdditionalProperties.push({ '@type': 'PropertyValue', name: t(pageLang, 'product.guarantee'), value: `${garantieMois} ${t(pageLang, 'product.monthsWord')}` });
    } else if (warrantyYears) {
      enrichedAdditionalProperties.push({ '@type': 'PropertyValue', name: t(pageLang, 'product.guarantee'), value: `${warrantyYears} ${t(pageLang, 'product.yearsWord')}` });
    }
    /* Caractéristiques : les MÊMES que le tableau de la fiche (show.ejs, les
       6 premières de product.specs, libellé + valeur, sans doublon), déjà
       passées au filtre des allégations. Retirés (audit du 25/09/2026) :
       « Test qualité : Testé sur banc », ajouté d'office à toutes les fiches et
       faux pour l'occasion, les kits neufs et le clonage ; le délai
       d'expédition, qui contredisait souvent celui affiché. Google demande de
       ne baliser que ce que la page montre. */
    const libellesVus = new Set();
    for (const s of (Array.isArray(product.specs) ? product.specs : [])) {
      if (libellesVus.size >= 6) break;
      if (!s || typeof s !== 'object') continue;
      const k = String(s.label || '').trim(); // la vue ne lit que label
      const v = String(s.value || '').trim();
      if (!k || !v || libellesVus.has(k.toLowerCase())) continue;
      libellesVus.add(k.toLowerCase());
      if (['référence', 'type', 'garantie', 'expédition'].includes(k.toLowerCase())) continue;
      enrichedAdditionalProperties.push({ '@type': 'PropertyValue', name: k, value: v });
    }

    const categoryNameForSchema = typeof product.category === 'string' ? product.category.trim() : '';

    /* Avis clients : ceux saisis dans le back-office (/admin/avis-produits),
       affichés sur la fiche ET balisés (AggregateRating + Review) — ce sont
       eux qui font apparaître les étoiles dans Google. Sans avis publié, aucun
       bloc : l'ancienne note en dur (4.2 / 37) avait été retirée en 07/2026,
       risque d'action manuelle pour données structurées trompeuses. */
    const avisProduit = await productReviews.pourFiche(product._id);
    const avisJsonLd = productReviews.jsonLd(avisProduit);

    /* Port réel vers le pays de la page (audit du 25/09/2026). Le JSON-LD
       annonçait « livraison gratuite en 1 à 3 jours » sur toutes les fiches,
       alors que les CGV (art. 4 et 7.2) facturent le port et prévoient 3 à 6
       jours ouvrés d'expédition pour les pièces lourdes : Google peut
       l'afficher tel quel dans les fiches marchandes — fausse déclaration.
       Même fonction que le panier : le montant annoncé est celui qui sera
       encaissé (0 pour le service de clonage, aller-retour inclus). Aucun
       délai : il dépend de la pièce et du stock, la fiche l'affiche. */
    const paysPage = PAYS_DE_LA_LANGUE[pageLang] || 'FR';
    let portDomicileCents = null;
    const clePort = [paysPage, product.serviceType || '', product.shippingClassId ? String(product.shippingClassId) : '', categorieFr || ''].join('|');
    const portEnCache = cachePortJsonLd.get(clePort);
    if (portEnCache && Date.now() - portEnCache.t < PORT_JSONLD_TTL_MS) {
      portDomicileCents = portEnCache.v;
    } else if (dbConnected) {
      try {
        const { getShippingMethods } = require('../services/shippingPricing');
        const methodes = await getShippingMethods(dbConnected, [{ ...product, category: categorieFr }], { country: paysPage }, pageLang);
        const domicile = methodes.find((m) => m && m.id === 'domicile');
        portDomicileCents = domicile && Number.isFinite(domicile.priceCents) ? domicile.priceCents : null;
        if (cachePortJsonLd.size > 500) cachePortJsonLd.clear();
        cachePortJsonLd.set(clePort, { v: portDomicileCents, t: Date.now() });
      } catch (err) {
        console.error('[product] port JSON-LD :', err && err.message);
      }
    }

    /* MPN : une vraie référence de pièce seulement. Le code moteur ou boîte
       (« DQ200 », « 2KD-FTV » sur un différentiel) n'est pas un numéro de
       pièce ; un gabarit jamais rempli (« A176350XXXX ») non plus. */
    const refPiece = compatibleReferences.find((r) => {
      const v = String(r || '').trim();
      return v.length >= 5 && /\d/.test(v) && /^[A-Z0-9][A-Z0-9 .\-\/]*$/i.test(v) && !/X{3,}/i.test(v);
    }) || undefined;

    const schemaProduct = {
      /* @type='Product' uniquement : AutomotivePart n'est pas un type
       * Schema.org valide (causait 908 erreurs structured data). Le signal
       * "auto-parts" passe via category + isAccessoryOrSparePartFor. */
      '@type': 'Product',
      name: product.name,
      description: truncateText(descriptionForSchema, 5000),
      sku: skuText || undefined,
      mpn: refPiece,
      productID: skuText || undefined,
      category: categoryNameForSchema || undefined,
      brand: schemaBrandName ? { '@type': 'Brand', name: schemaBrandName } : undefined,
      /* manufacturer : retiré. Autoliva ne fabrique ni ne reconditionne
         lui-même (partenaire reconditionneur, pièces d'occasion) : le déclarer
         fabricant de chaque pièce était faux. */
      itemCondition: schemaCondition || undefined,
      image: ogImage || undefined,
      /* isAccessoryOrSparePartFor : retiré. Le champ exigeait Vehicle objects
       * (sous-type de Product), qui demandait name + offers/rating/review
       * sur CHAQUE véhicule. Sans ça : 1099-1154 erreurs structured data.
       * La compatibilité véhicule reste exposée par d'autres canaux (cf.
       * commentaire sur fitsVehicles). */
      // isAccessoryOrSparePartFor: <removed>,
      additionalProperty: enrichedAdditionalProperties.length ? enrichedAdditionalProperties : undefined,
      /* hasMerchantReturnPolicy : retiré de la fiche. Il annonçait un retour
         GRATUIT sous 30 jours (confusion avec le retour de l'ancienne pièce en
         échange standard), alors que les CGV (art. 9) prévoient 14 jours, frais
         de retour à la charge du client. La politique réelle est déclarée une
         fois, sur l'organisation (services/organisationSchema.js). */
      aggregateRating: avisJsonLd.aggregateRating,
      review: avisJsonLd.review,
      offers: price
        ? {
            '@type': 'Offer',
            url: canonicalUrl,
            priceCurrency: 'EUR',
            price,
            priceValidUntil: priceValidUntil || undefined,
            availability: product.inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
            itemCondition: schemaCondition || undefined,
            seller: { '@type': 'OnlineStore', '@id': idOrganisation(getPublicBaseUrlFromReq(req)), name: brand.NAME },
            shippingDetails: portDomicileCents != null
              ? {
                  '@type': 'OfferShippingDetails',
                  shippingRate: { '@type': 'MonetaryAmount', value: (portDomicileCents / 100).toFixed(2), currency: 'EUR' },
                  shippingDestination: { '@type': 'DefinedRegion', addressCountry: paysPage },
                }
              : undefined,
            warranty: (garantieMois || warrantyYears)
              ? {
                  '@type': 'WarrantyPromise',
                  durationOfWarranty: garantieMois
                    ? { '@type': 'QuantitativeValue', value: garantieMois, unitCode: 'MON' }
                    : { '@type': 'QuantitativeValue', value: warrantyYears, unitCode: 'ANN' },
                  /* PartsAndLabor : la garantie commerciale « n'entraîne aucun
                     frais pour le consommateur (main-d'œuvre, pièces, transport
                     retour) » (CGV art. 12.2) — la main-d'œuvre de la REMISE EN
                     ÉTAT, pas celle de la pose, que la fiche exclut. */
                  warrantyScope: 'https://schema.org/PartsAndLabor',
                }
              : undefined,
          }
        : undefined,
    };
    /* Même condition que la vue (show.ejs) : pas de FAQ balisée qu'on ne voit pas. */
    const schemaFaqPage = product.sections && product.sections.showFaq && Array.isArray(product.faqs) && product.faqs.length
      ? {
          '@type': 'FAQPage',
          mainEntity: product.faqs
            .filter((faq) => faq && faq.question && faq.answer)
            .map((faq) => ({
              '@type': 'Question',
              name: normalizeMetaText(toPlainText(faq.question)),
              acceptedAnswer: {
                '@type': 'Answer',
                text: normalizeMetaText(toPlainText(faq.answer)),
              },
            }))
            .filter((faq) => faq.name && faq.acceptedAnswer && faq.acceptedAnswer.text),
        }
      : null;

    const baseUrl = getPublicBaseUrlFromReq(req);
    const langPrefix = req.lang === 'en' ? '/en' : '';
    const pathWithoutLang = res.locals.currentPathWithoutLang || req.path;
    const hreflang = buildHreflangSet(baseUrl, pathWithoutLang);
    const categoryName = typeof product.category === 'string' ? product.category.trim() : '';
    /* Lien du fil d'Ariane : le VRAI slug du document Category (et sa version
       allemande sous /de). Il était fabriqué en slugifiant le nom affiché —
       « Mécatroniques & calculateurs » → /categorie/mecatroniques-calculateurs,
       404 en français ; et sous /de, l'URL française avec un slug allemand
       (/categorie/transfergetriebe), 404 elle aussi. Le nom AFFICHÉ, lui, reste
       celui de la page (traduit en allemand). */
    const cheminCategorie = await categoryI18n.lienCategorie(categorieFr, pageLang);
    const categoryUrl = cheminCategorie ? (baseUrl ? `${baseUrl}${cheminCategorie}` : cheminCategorie) : '';

    const breadcrumbItems = [
      {
        '@type': 'ListItem',
        position: 1,
        /* Le fil VISIBLE était traduit, celui des données structurées non —
           et c'est celui-là que Google lit. */
        name: t(req.lang, 'breadcrumb.homeLd'),
        item: baseUrl ? `${baseUrl}${langues.prefixe(pageLang)}/` : '/',
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: t(req.lang, 'breadcrumb.catalogLd'),
        item: baseUrl ? `${baseUrl}${langues.prefixe(pageLang)}/produits` : '/produits',
      },
    ];

    if (categoryName && categoryUrl) {
      breadcrumbItems.push({
        '@type': 'ListItem',
        position: 3,
        name: categoryName,
        item: categoryUrl,
      });
    }

    breadcrumbItems.push({
      '@type': 'ListItem',
      position: breadcrumbItems.length + 1,
      name: product.name,
      item: canonicalUrl,
    });

    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        schemaProduct,
        ...(schemaFaqPage && Array.isArray(schemaFaqPage.mainEntity) && schemaFaqPage.mainEntity.length ? [schemaFaqPage] : []),
        {
          '@type': 'BreadcrumbList',
          itemListElement: breadcrumbItems,
        },
      ],
    })
      /* '\\u003c' (six caractères) et non '\u003c', qui ne remplaçait « < »
         que par lui-même : un « </script> » dans un nom de fiche fermait le bloc. */
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');

    let relatedProducts = [];
    let relatedBlogPosts = [];

    if (dbConnected) {
      const relatedFilter = { _id: { $ne: id } };
      if (product.category) {
        relatedFilter.category = product.category;
      }

      relatedProducts = await Product.find(relatedFilter)
        .sort({ updatedAt: -1 })
        .limit(4)
        .lean();

      relatedProducts = relatedProducts.map(normalizeProduct);

      if (relatedProducts.length < 4) {
        const already = relatedProducts.map((p) => String(p._id));
        const fallbackFilter = { _id: { $nin: [id, ...already] } };

        const fallback = await Product.find(fallbackFilter)
          .sort({ updatedAt: -1 })
          .limit(4 - relatedProducts.length)
          .lean();

        relatedProducts = relatedProducts.concat(fallback.map(normalizeProduct));
      }

      /* Les articles liés d'une fiche allemande étaient servis en français,
         titre et lien compris. */
      const blogLang = pageLang;
      const mappedBlogCard = (b) => {
        const f = blogI18n.blogFields(b, blogLang);
        const publishedAt = b.publishedAt || b.createdAt || null;
        const minutes = Number.isFinite(b.readingTimeMinutes) && b.readingTimeMinutes > 0
          ? b.readingTimeMinutes
          : estimateReadingTimeMinutes(f.contentHtml);
        const excerpt = (f.excerpt || '').trim() || truncateText(stripHtml(f.contentHtml), 140);
        const categoryLabel = blogI18n.blogCategoryLabel(b.category, blogLang) || 'Blog';

        return {
          id: String(b._id),
          slug: String(b.slug),
          title: f.title,
          excerpt,
          imageUrl: b.coverImageUrl || '',
          categoryLabel,
          dateLabel: formatDateFRShort(publishedAt),
          readTimeLabel: blogLang === 'de' ? `${minutes} Min.` : (blogLang === 'en' ? `${minutes} min read` : `${minutes} min`),
          url: blogI18n.blogUrl(b.slug, blogLang),
        };
      };

      const blogProjection = `slug title excerpt coverImageUrl category publishedAt createdAt readingTimeMinutes contentHtml ${blogI18n.DE_PROJECTION}`;
      /* Ne proposer que des articles traduits : sinon le lien allemand mène à
         un article français. */
      const blogFilterLang = blogI18n.blogLangFilter(blogLang);

      const chosenIds = Array.isArray(product.relatedBlogPostIds) ? product.relatedBlogPostIds : [];
      const chosenObjectIds = chosenIds
        .filter((v) => mongoose.Types.ObjectId.isValid(v))
        .map((v) => new mongoose.Types.ObjectId(v));

      /* Articles en 410 ou sortis de Google : jamais proposés depuis une fiche
         (politique d'indexation, plan SEO A5.5). */
      const chosenDocs = chosenObjectIds.length
        ? await BlogPost.find(seoIndexPolicy.publicBlogFilter({ _id: { $in: chosenObjectIds }, isPublished: true, ...blogFilterLang }, { lang: blogLang }))
            .select(`_id ${blogProjection}`)
            .lean()
        : [];

      const chosenById = new Map((chosenDocs || []).map((d) => [String(d._id), d]));
      const chosenOrdered = chosenObjectIds
        .map((oid) => chosenById.get(String(oid)))
        .filter(Boolean);

      const fromArticlesDocs = await BlogPost.find(seoIndexPolicy.publicBlogFilter({
        isPublished: true,
        ...blogFilterLang,
        relatedProductIds: new mongoose.Types.ObjectId(id),
      }, { lang: blogLang }))
        .sort({ publishedAt: -1, createdAt: -1 })
        .limit(6)
        .select(`_id ${blogProjection}`)
        .lean();

      const merged = [];
      const seen = new Set();
      for (const d of chosenOrdered) {
        const key = d && d._id ? String(d._id) : '';
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(d);
      }
      for (const d of (fromArticlesDocs || [])) {
        const key = d && d._id ? String(d._id) : '';
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(d);
      }

      relatedBlogPosts = merged
        .filter((b) => b && b.slug)
        .slice(0, 4)
        .map(mappedBlogCard);
    } else {
      relatedProducts = demoProducts
        .filter((p) => String(p._id) !== String(id))
        .slice(0, 4)
        .map(normalizeProduct);
    }

    relatedProducts = (relatedProducts || []).map((p) => {
      const rawImage = p.imageUrl
        || (Array.isArray(p.galleryUrls) && p.galleryUrls.find((u) => typeof u === 'string' && u.trim()))
        || '';
      return {
        ...p,
        publicPath: buildProductPublicPath(p),
        imageUrl: buildSeoMediaUrl(rawImage, p.name),
      };
    });

    /* Maintenant que la description est de nouveau AFFICHÉE, l'ancien nom ne doit
       pas y ressortir : 6 325 fiches importées disent encore « Car Parts France ».
       Description masquée (voir plus haut) : rien n'est calculé, et la vue ne
       retombe pas sur product.description (drapeau descriptionAffichee). */
    const descriptionRaw = motifSansDescription
      ? ''
      : sanitizeBrandLeak(product.description || product.shortDescription || '');
    const descriptionNormalized = normalizeImportedText(descriptionRaw);
    const htmlCandidate = looksLikeHtml(descriptionNormalized)
      ? descriptionNormalized
      : markdownToHtml(descriptionNormalized);
    /* Un lien vers un article en 410 ne survit pas dans la description. */
    const safeDescriptionHtml = seoIndexPolicy.retirerLiensDisparus(sanitizeProductHtml(htmlCandidate));

    product = {
      ...product,
      publicPath: canonicalPath,
      descriptionHtmlSafe: safeDescriptionHtml,
      descriptionText: toPlainText(descriptionRaw),
      displayOptions: productOptions.getProductPageOptions(product.options),
    };

    // hreflang : dès qu'une traduction publiée existe (DE, EN), on relie les
    // versions (émis sur la page FR ET les pages traduites → Google les
    // apparie). L'anglais n'est déclaré qu'ouvert et relu (listeHreflang).
    // Sinon, comportement FR mono-langue inchangé (fr + x-default).
    const _alternatives = {};
    for (const _l of langues.CALQUES) {
      if (!langues.estCalque(_l)) continue;
      const _loc = product.localizations && product.localizations[_l];
      const _traduite = pageLang === _l || !!(_loc && _loc.translatedAt);
      if (!_traduite) continue;
      const _slug = (pageLang === _l ? product._localizedSlug : productI18n.localizedSlug(product, _l)) || product.slug || id;
      const _href = `${baseUrl}${langues.prefixe(_l)}/produits/${encodeURIComponent(_slug)}-${id}`;
      _alternatives[_l] = _l === 'en' ? { href: _href, relu: !!(_loc && _loc.reviewedAt) } : _href;
    }
    let hreflangTags;
    if (Object.keys(_alternatives).length) {
      const _frHref = `${baseUrl}${buildProductPublicPath(product)}`;
      hreflangTags = listeHreflang(_frHref, _alternatives);
    } else {
      hreflangTags = [
        { lang: 'fr', href: canonicalUrl },
        { lang: 'x-default', href: canonicalUrl },
      ];
    }

    /* Maillage interne : on récupère parent vehicle landings + parent category
       depuis le service. La logique relatedProducts / relatedBlogPosts existante
       reste en place et est préservée pour ne pas régresser. */
    let productLinking = { parentVehicleLandings: [], parentCategory: null };
    try {
      const linking = await require('../services/internalLinking').getProductLinkingData(product);
      productLinking = {
        parentVehicleLandings: linking.parentVehicleLandings || [],
        parentCategory: linking.parentCategory || null,
      };
    } catch (err) {
      console.error('[product] internalLinking error :', err && err.message);
    }

    /* Accessoires recommandés : produits du catalogue liés (product.accessories),
       dans l'ordre choisi. Alimente « Complétez votre montage » avec un vrai
       ajout au panier. Section masquée si aucun accessoire lié/publié. */
    let productAccessories = [];
    try {
      const accIds = Array.isArray(product.accessories)
        ? product.accessories.map((v) => String(v)).filter((v) => mongoose.Types.ObjectId.isValid(v))
        : [];
      if (dbConnected && accIds.length) {
        const accDocs = await Product.find({ _id: { $in: accIds }, isPublished: true }).limit(8).lean();
        const byId = new Map(accDocs.map((p) => [String(p._id), p]));
        productAccessories = accIds
          .map((accId) => byId.get(String(accId)))
          .filter(Boolean)
          .map((pBrut) => {
            /* Même calque que les cartes du catalogue allemand : sans lui, la
               section « Complétez votre montage » d'une fiche /de affichait des
               noms français et renvoyait vers la fiche FR, dont le GET remettait
               la session — donc la commande et les e-mails — en français. */
            const p = isLocalized ? productI18n.localizeProduct(pBrut, pageLang) : pBrut;
            const rawImg = p.imageUrl
              || (Array.isArray(p.galleryUrls) && p.galleryUrls.find((u) => typeof u === 'string' && u.trim()))
              || '';
            return {
              _id: String(p._id),
              name: p.name,
              sku: p.sku || '',
              priceCents: Number(p.priceCents) || 0,
              inStock: p.inStock !== false,
              condition: (p.badges && p.badges.condition) || '',
              /* Pfand encaissé à la commande : la carte allemande l'annonce à
                 côté du prix, avant son bouton d'ajout au panier (PAngV). */
              depositUpfrontCents: (p.consigne && p.consigne.enabled === true && p.consigne.chargeUpfront === true
                && Number(p.consigne.amountCents) > 0) ? Math.floor(Number(p.consigne.amountCents)) : 0,
              imageUrl: buildSeoMediaUrl(rawImg, p.name),
              publicPath: isLocalized
                ? langues.prefixe(pageLang) + '/produits/' + encodeURIComponent(productI18n.localizedSlug(pBrut, pageLang)) + '-' + pBrut._id
                : buildProductPublicPath(p),
            };
          });
      }
    } catch (err) {
      console.error('[product] accessories error :', err && err.message);
    }

    /* Loi allemande sur l'affichage des prix (PAngV) : la fiche allemande doit
       dire « zzgl. Versand » près du prix. On donne le montant réel vers
       l'Allemagne (zone Europe de la classe d'expédition), pas un renvoi vague.
       Même fonction que le panier et le paiement (getShippingMethods), avec la
       catégorie française : le montant annoncé est celui qui sera encaissé.
       Pas pour le service de clonage : aller-retour inclus, aucun port facturé. */
    let versandDeCents = null;
    /* Même chose en anglais, vers le Royaume-Uni : le visiteur voit le port
       réellement encaissé pour sa destination, pas le tarif France. */
    if (PAYS_DE_LA_LANGUE[res.locals.lang] && dbConnected && product.serviceType !== 'standalone_cloning') {
      try {
        const { getShippingMethods } = require('../services/shippingPricing');
        const methodes = await getShippingMethods(dbConnected, [{ ...product, category: categorieFr }], { country: PAYS_DE_LA_LANGUE[res.locals.lang] }, res.locals.lang);
        const domicile = methodes.find((m) => m && m.id === 'domicile');
        versandDeCents = domicile && Number.isFinite(domicile.priceCents) ? domicile.priceCents : null;
      } catch (err) {
        console.error('[product] versand DE :', err && err.message);
      }
    }

    if (req.session) delete req.session.cartError;
    return res.render('products/show', {
      title: seoTitle,
      metaDescription,
      canonicalUrl,
      ...hreflang,
      hreflangTags,
      ogTitle: seoTitle,
      ogDescription: metaDescription,
      ogUrl: canonicalUrl,
      ogImage,
      ogSiteName: brand.NAME,
      ogType: 'product',
      // Brouillon (isPublished:false) → non indexable, mais les liens restent suivis.
      // Évite l'indexation prématurée d'une fiche non publiée (accessible en aperçu).
      metaRobots: product.isPublished === false ? 'noindex, follow' : undefined,
      jsonLd,
      dbConnected,
      returnTo: req.originalUrl,
      errorMessage,
      product,
      /* Voir « Allégations non prouvées » plus haut. La vue masque le bloc
         description, les mentions ISO 9001 du gabarit, et fait passer ses
         propres textes (« nos ateliers ») par le même filtre que la fiche. */
      descriptionAffichee: !motifSansDescription,
      iso9001Affichable: !allegations.regles.has('iso9001'),
      pieceNeuve,
      blocsReconditionnes,
      filtreAllegations: (texte) => claimFilter.filtrer(texte, allegations),
      categoryUrl,
      categoryName,
      relatedProducts,
      relatedBlogPosts,
      productAccessories,
      productLinking,
      versandDeCents,
      avisProduit,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  listProducts,
  getVehicleTreeApi,
  getProduct,
  getProductBySlug,
  // Helpers exposés pour réutilisation (ex: productListingService)
  escapeRegex,
  toNumberOrNull,
  normalizeProduct,
};
