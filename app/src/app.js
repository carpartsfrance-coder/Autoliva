const express = require('express');
const session = require('express-session');
const path = require('path');
const mongoose = require('mongoose');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const wpRedirects = require('./middlewares/wpRedirects');
const wwwCanonical = require('./middlewares/wwwCanonical');
const cpfRedirects = require('./middlewares/cpfRedirects');
const i18nMiddleware = require('./middlewares/i18n');
const { t, redirectionFrGardantLaLangue } = require('./services/i18n');
const captureAttribution = require('./middlewares/captureAttribution');
const brand = require('./config/brand');

const app = express();

app.disable('x-powered-by');

const isProd = process.env.NODE_ENV === 'production';
const oneDayMs = 24 * 60 * 60 * 1000;

const sessionSecret = typeof process.env.SESSION_SECRET === 'string' ? process.env.SESSION_SECRET.trim() : '';
if (isProd && (!sessionSecret || sessionSecret === 'dev_secret_change_me')) {
  throw new Error('SESSION_SECRET manquant en production');
}

/* ── Sonde de santé — AVANT TOUT LE RESTE ────────────────────────────────────
 *
 * Volontairement en première position, et volontairement SANS accès à la base.
 *
 * Panne du 21/08/2026 : le port ne s'ouvrait qu'une fois MongoDB connectée.
 * Render, ne recevant rien, concluait à une instance morte et redémarrait —
 * ce qui relançait un démarrage qui attendait une base déjà surchargée. La
 * boucle « ==> Instance restarted » s'auto-entretenait.
 *
 * Cette route répond tant que le processus Node est vivant. Elle renvoie
 * l'état de la base à titre d'INFORMATION, jamais comme condition : un site
 * dégradé doit rester joignable, sinon on perd aussi les pages statiques, le
 * back-office et toute chance de diagnostiquer.
 *
 * ⚠ À pointer comme « Health Check Path » dans les réglages Render.
 */
app.get('/health', (req, res) => {
  const etats = ['deconnectee', 'connectee', 'connexion', 'deconnexion'];
  const readyState = require('mongoose').connection.readyState;
  res.status(200).json({
    ok: true,
    base: etats[readyState] || String(readyState),
    uptimeSec: Math.round(process.uptime()),
    memoireMo: Math.round(process.memoryUsage().rss / 1048576),
  });
});

app.use((req, res, next) => {
  if (isProd) {
    res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');

  next();
});

// trust proxy AVANT les middlewares qui dépendent de req.hostname / X-Forwarded-*
if (isProd) {
  app.set('trust proxy', 1);
}

// carpartsfrance.fr -> autoliva.com 301 redirect (must run before wwwCanonical
// so we redirect to the new brand directly, without going through www→non-www first).
app.use(cpfRedirects);

// Canonical www redirect (301) — must be before all other routes
app.use(wwwCanonical);

// ── Anti-scraping : chemins bidons ─────────────────────────────────────────
// URLs portugaises/espagnoles (« loja »/« tienda » = boutique, « marca » =
// marque, « modelo » = modèle) que SEULS des bots/scrapers visitent — ce ne
// sont pas des routes Autoliva. On rejette tôt (403, avant session / i18n /
// analytics / rendu) pour économiser les ressources ET sortir ces hits des
// statistiques visiteurs. NB : arrête ce pattern précis, pas un scraper qui
// bascule sur de vraies URLs — pour ça, Cloudflare/WAF en amont.
const BOT_PROBE_PATH = /^\/(loja|tienda|marca|modelo)(\/|$)/i;
app.use((req, res, next) => {
  if (BOT_PROBE_PATH.test(req.path)) {
    return res.status(403).type('text/plain').send('Forbidden');
  }
  next();
});

function isSameOrigin(req) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : '';
  if (!host) return true;

  // En développement, localhost est toujours accepté
  if (!isProd && /^localhost(:\d+)?$/.test(host)) return true;

  // Construire la liste de domaines de confiance
  const trustedHosts = new Set();

  // 1. Host header (peut déjà être le bon domaine selon le proxy)
  trustedHosts.add(host);

  // 2. X-Forwarded-Host (envoyé par certains reverse proxies)
  const fwdHost = req.headers['x-forwarded-host'];
  if (typeof fwdHost === 'string' && fwdHost) {
    fwdHost.split(',').forEach(h => trustedHosts.add(h.trim()));
  }

  // 3. SITE_URL (.env)
  const siteUrl = process.env.SITE_URL || '';
  if (siteUrl) {
    try { trustedHosts.add(new URL(siteUrl).host); } catch (_) {}
  }

  // 4. req.hostname (Express, tient compte de trust proxy)
  if (req.hostname) {
    trustedHosts.add(req.hostname);
    // Ajouter aussi hostname:port si le port est non-standard
    const port = req.headers.host && req.headers.host.includes(':')
      ? req.headers.host.split(':')[1] : '';
    if (port && port !== '443' && port !== '80') {
      trustedHosts.add(req.hostname + ':' + port);
    }
  }

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  // "null" est envoyé par certains navigateurs (Chrome derrière reverse proxy, privacy redirect, sandboxed iframe)
  // On le traite comme absent et on tombe sur le check Referer ou le fallback
  if (origin && origin !== 'null') {
    try {
      const originHost = new URL(origin).host;
      if (trustedHosts.has(originHost)) return true;
      // Comparer aussi sans le port (:443 est souvent omis par le navigateur)
      const originHostname = new URL(origin).hostname;
      for (const th of trustedHosts) {
        if (th === originHostname || th.split(':')[0] === originHostname) return true;
      }
      if (!isProd && /^localhost(:\d+)?$/.test(originHost)) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
  if (referer) {
    try {
      const refHost = new URL(referer).host;
      if (trustedHosts.has(refHost)) return true;
      const refHostname = new URL(referer).hostname;
      for (const th of trustedHosts) {
        if (th === refHostname || th.split(':')[0] === refHostname) return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  // Pas d'Origin ni Referer → navigateur légitime (form submit dans certains cas)
  return true;
}

app.use((req, res, next) => {
  const method = req.method;
  const isWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  if (!isWrite) return next();

  const p = typeof req.path === 'string' ? req.path : '';
  // Exclure les endpoints qui n'ont pas besoin de protection CSRF
  if (p === '/commande/paiement/webhook') return next();
  if (p === '/admin/connexion' || p === '/admin/reinitialiser' || p === '/admin/deconnexion') return next();

  const shouldProtect = /^(\/admin|\/compte|\/contact|\/devis|\/commande|\/newsletter)(\/|$)/.test(p);
  if (!shouldProtect) return next();

  if (!isSameOrigin(req)) {
    console.warn('[CSRF] Blocked:', method, p, '| Host:', req.headers.host, '| Origin:', req.headers.origin, '| Referer:', req.headers.referer, '| X-Fwd-Host:', req.headers['x-forwarded-host']);
    return res.status(403).send('Requête refusée.');
  }

  return next();
});

// En dev, on désactive upgrade-insecure-requests et HSTS : Safari les applique
// strictement même sur http://localhost, ce qui casse le chargement des CSS/JS
// (Chrome est plus permissif sur localhost mais on ne peut pas s'y fier).
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: [
        "'self'",
        "'unsafe-inline'",
        "https://cdn.jsdelivr.net",
        "https://www.googletagmanager.com",
        "https://googletagmanager.com",
        "https://*.google-analytics.com",
        "https://www.googleadservices.com",
        "https://*.googleadservices.com",
        "https://googleads.g.doubleclick.net",
        "https://*.g.doubleclick.net",
        "https://www.google.com",
        "https://js.mollie.com",
        "https://js.scalapay.com",
        "https://getcomptoir.fr",
      ],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: [
        "'self'",
        "data:",
        "https:",
      ],
      connectSrc: [
        "'self'",
        "https://*.google-analytics.com",
        "https://*.analytics.google.com",
        "https://www.googletagmanager.com",
        "https://*.g.doubleclick.net",
        "https://*.googleadservices.com",
        // Balise Google Ads (conversions, remarketing, liaison des conversions) :
        // domaines demandés par Google pour connect-src
        // (developers.google.com/tag-platform/security/guides/csp, section « Google Ads »).
        // Sans eux, les mesures partaient bloquées après l'accord du bandeau
        // cookies (vu le 30/11/2026 : ad.doubleclick.net/ccm/s/collect refusé).
        "https://ad.doubleclick.net",
        "https://pagead2.googlesyndication.com",
        "https://www.google.com",
        // www.google.<pays> : Google choisit le pays du visiteur ; on garde les
        // pays où l'on livre (config/shippingZones.js), outre-mer compris (.fr).
        "https://www.google.fr",
        "https://www.google.be",
        "https://www.google.de",
        "https://www.google.es",
        "https://www.google.it",
        "https://www.google.pt",
        "https://www.google.nl",
        "https://www.google.lu",
        "https://www.google.ch",
        "https://www.google.at",
        "https://www.google.ie",
        "https://*.mollie.com",
        "https://*.scalapay.com",
        "https://getcomptoir.fr",
      ],
      frameSrc: [
        "'self'",
        "https://www.youtube.com",
        "https://www.youtube-nocookie.com",
        "https://player.vimeo.com",
        "https://js.mollie.com",
        "https://www.googletagmanager.com",
        "https://td.doubleclick.net",
        "https://www.google.com",
      ],
      formAction: ["'self'", "https://*.mollie.com", "https://*.scalapay.com"],
      // null = ne pas émettre la directive (important en dev sur http://localhost)
      upgradeInsecureRequests: isProd ? [] : null,
    },
  },
  // HSTS uniquement en prod derrière HTTPS. En dev, Safari mémoriserait le host
  // et refuserait le HTTP pendant 1 an.
  strictTransportSecurity: isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Trop de tentatives de connexion. Réessayez dans 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/admin/connexion', adminLoginLimiter);

// Headers de sécurité sur toutes les routes /admin et /comptable
const backOfficeSecurityHeaders = (req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // CSP basique : pas d'iframe, scripts/styles uniquement self + inline (Tailwind/EJS),
  // images self/data/https (pour les uploads et thumbnails).
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // blob: nécessaire pour les previews d'upload via URL.createObjectURL
      // (drag & drop d'images et vidéos sur la page produit admin).
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      // jsdelivr : nécessaire pour Chart.js (graphiques du tableau de bord admin).
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  );
  next();
};
app.use('/admin', backOfficeSecurityHeaders);
app.use('/comptable', backOfficeSecurityHeaders);

const secureCookieFromEnv =
  process.env.SESSION_COOKIE_SECURE === 'true'
    ? true
    : process.env.SESSION_COOKIE_SECURE === 'false'
      ? false
      : null;

const shouldUseSecureCookie = secureCookieFromEnv === null ? isProd : secureCookieFromEnv;

const indexRouter = require('./routes');
const productsRouter = require('./routes/products');
const categoriesRouter = require('./routes/categories');
const searchRouter = require('./routes/search');
const cartRouter = require('./routes/cart');
const accountRouter = require('./routes/account');
const newsletterRouter = require('./routes/newsletter');
const checkoutRouter = require('./routes/checkout');
const legalRouter = require('./routes/legal');
const blogRouter = require('./routes/blog');
const adminRouter = require('./routes/admin');
const comptableRouter = require('./routes/comptable');
const mediaRouter = require('./routes/media');
const savApi = require('./routes/api/sav');
const seoController = require('./controllers/seoController');
const analyticsController = require('./controllers/analyticsController');
const siteSettings = require('./services/siteSettings');

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

/* Webhooks Ringover — monté AVANT express.json() à dessein : la vérification
   de signature porte sur les OCTETS REÇUS, et un parseur JSON global les aurait
   déjà consommés. `JSON.stringify(JSON.parse(x))` ne redonne pas `x` (ordre des
   clés, espaces, flottants), ce qui invaliderait toute signature. */
app.use('/api/ringover', require('./routes/api/ringover'));

// Limite relevée à 2 Mo : l'import produits par JSON (/admin/api/products/import)
// peut envoyer un lot de plusieurs centaines de fiches.
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));

let compression = null;
try {
  compression = require('compression');
} catch (err) {
  compression = null;
}

let MongoStore = null;
try {
  MongoStore = require('connect-mongo');
} catch (err) {
  MongoStore = null;
}

/* Images média (/media/:id, GridFS) montées AVANT compression + session :
 *  - pas de gzip inutile sur des images déjà compressées (CPU + latence) ;
 *  - pas de Set-Cookie de session sur les images → Cloudflare peut enfin les
 *    cacher à l'edge (sinon cf-cache-status=DYNAMIC : chaque image refrappe
 *    l'origine Render à ~0,22 s).
 * Le streaming GridFS n'a besoin d'aucun middleware applicatif. */
app.use('/media', mediaRouter);

if (compression) {
  app.use(compression());
}

// MCP server (Cowork business analytics) — monté avant la session/i18n
// car c'est un endpoint JSON-RPC stateless, sans cookies ni HTML.
const { mountMcp } = require('./mcp/server');
mountMcp(app);

app.get('/favicon.ico', (req, res) => {
  res.status(204).end();
});

/* Routes SEO publiques montées AVANT le middleware session.
   Sinon express-session monkey-patche res.end() et rajoute un Set-Cookie
   sur sitemap.xml/robots.txt — Google Search Console tombe alors sur
   "Impossible de lire le sitemap" et le CDN ne peut plus cacher la réponse.
   Ces handlers n'ont pas besoin de session, ni de cart, ni de res.locals
   applicatifs : ils interrogent directement les modèles Mongoose. */
/* Limiteur dédié aux routes de crawl (sitemaps, flux Merchant).
 *
 * Pourquoi (diagnostic du 08/2026) : ces routes sont montées AVANT le
 * limiteur général `publicSiteLimiter` (plus bas), donc aucun robot n'y était
 * freiné. Or elles sont les plus coûteuses du site : /sitemap-vehicles.xml ne
 * finissait pas (>120 s), le flux Merchant pèse 28 Mo, /sitemap-products.xml
 * 11 Mo. Mesuré : un seul appel suffisait à faire passer /produits de 2 s à
 * 8 s pour tous les visiteurs.
 *
 * Pas d'exception sur le seul user-agent : n'importe qui peut se déclarer
 * « Googlebot ». Google demande un sitemap quelques fois par jour, jamais vingt
 * fois en dix minutes ; un scraper, lui, est freiné. Les caches et verrous
 * posés sur chaque route font le reste.
 *
 * Plan de reprise SEO du 14/09/2026 (action A4.3) — deux corrections, à mettre
 * en ligne AVANT de resoumettre le moindre sitemap :
 *   - la clé est l'adresse du VISITEUR (CF-Connecting-IP / True-Client-IP),
 *     plus req.ip : derrière Cloudflare, req.ip peut être le nœud Cloudflare,
 *     partagé — un scraper épuisait alors le quota de Googlebot, et Google
 *     compte un 429 comme une erreur serveur ;
 *   - Googlebot, Storebot-Google, AdsBot-Google et Bingbot VÉRIFIÉS (DNS
 *     inverse puis direct, en cache, attente bornée) passent sans compter.
 *     Un faux Googlebot reste sous la limite. Voir services/robotsVerifies.js. */
const robotsVerifies = require('./services/robotsVerifies');
const { creerJournalAgents } = require('./services/journalAgents');

/* Langue du visiteur AVANT le middleware i18n (les limiteurs s'exécutent plus
   haut) : préfixe d'URL, sinon la préférence mémorisée — la même que lit le
   tunnel, dont les URL sont françaises. */
function langueAvantI18n(req) {
  const langues = require('./config/langues');
  const duChemin = langues.langueDuChemin((req && req.path) || '');
  if (duChemin) return duChemin;
  const pref = req && req.session ? req.session.preferredLang : '';
  return langues.estCalque(pref) ? pref : 'fr';
}

/** L'appel attend-il du JSON (fetch de l'ajout au panier) plutôt qu'une page ? */
function attendDuJson(req) {
  const h = (req && req.headers) || {};
  if (h['x-requested-with']) return true;
  return typeof h.accept === 'string' && /application\/json/i.test(h.accept);
}

const crawlerRoutesLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  /* Une passe complète = l'index + ses 8 sous-sitemaps, soit ~9 requêtes.
     30 par 10 min et par IP laisse trois passes à un crawler pressé. */
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => robotsVerifies.cleLimiteur(req),
  skip: (req) => robotsVerifies.estRobotVerifie(req),
  handler: (req, res) => res.status(429).type('text/plain').send(t(langueAvantI18n(req), 'error.tooManyRequestsResource')),
});
app.use(['/sitemap.xml', /^\/sitemap-.*\.xml$/, '/google-merchant-feed.xml', '/google-merchant-feed-de.xml', '/google-merchant-feed-en.xml'], crawlerRoutesLimiter);

/* ─── Pages véhicules aspirées (30/09/2026) ───────────────────────────────────
 *
 * Un robot a pris /pieces-auto pour un catalogue à télécharger : 123 397
 * requêtes en 24 h, la MOITIÉ du trafic du site, à ~5 000 par heure sans
 * discontinuer, contre quelques centaines par jour jusque-là. L'instance
 * (1 CPU, 2 Go) est restée à 100 % de processeur toute la nuit ; Render l'a
 * redémarrée douze fois, dont trois pour dépassement mémoire. Chaque
 * redémarrage = le site indisponible pour tout le monde.
 *
 * Ces pages ne sont plus indexées depuis le 25/09 (famille « pieces-auto » de
 * SEO_PRUNE) et notre mesure d'audience n'y voit que 27 visites par jour : les
 * freiner ne coûte rien à personne. Un robot vérifié (Googlebot, Storebot,
 * AdsBot, Bingbot — DNS inverse, pas la simple déclaration) n'est jamais
 * compté : il doit pouvoir repasser lire le noindex qu'on vient d'y poser.
 *
 * 90 pages par 10 minutes et par visiteur : un humain qui parcourt les pages
 * véhicules n'en ouvre pas neuf par minute ; l'aspirateur, lui, en demande
 * plus de quatre-vingts. Un 429 porte Retry-After, que les moteurs respectent.
 *
 * Le limiteur ne suffira pas si le robot se répartit sur des centaines
 * d'adresses : c'est le journal des agents (posé juste avant, il compte TOUT,
 * y compris ce qui est freiné) qui dira alors qui appeler — ou qu'il faut
 * passer le domaine derrière Cloudflare. */
const journalPiecesAuto = creerJournalAgents({ nom: '/pieces-auto' });
const piecesAutoLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => robotsVerifies.cleLimiteur(req),
  skip: (req) => robotsVerifies.estRobotVerifie(req),
  handler: (req, res) => res
    .status(429)
    .set('Retry-After', '600')
    .type('text/plain')
    .send(t(langueAvantI18n(req), 'error.tooManyRequestsResource')),
});
/* Et un PLAFOND GLOBAL, parce que le limiteur par visiteur ne suffit pas.
 *
 * Première mesure, une fois le journal en ligne (30/09/2026, 10 h 14) : 867
 * requêtes en cinq minutes — ~10 400 par heure — réparties sur 33 agents et,
 * pour le seul premier d'entre eux, 172 adresses IP. Aucun ne se déclare
 * robot : ce sont des agents de Chrome mobile ordinaires. Un aspirateur qui
 * tourne sur un parc de proxys résidentiels ne dépasse jamais un quota par
 * adresse — 228 requêtes sur 172 adresses, c'est une requête et demie chacune.
 *
 * On protège donc la machine, pas les adresses : au-delà de 60 pages par
 * minute TOUS visiteurs confondus, la page n'est plus construite. Ces pages ne
 * sont plus indexées et reçoivent 27 visites par jour : le plafond ne gêne
 * personne, sauf celui qui en demande 170 par minute. Les robots vérifiés
 * n'y sont pas soumis, et un 429 refusé ici ne touche ni la base ni le
 * gabarit — il coûte mille fois moins cher qu'une page servie.
 *
 * Ce n'est pas la solution durable : le domaine derrière Cloudflare le serait.
 * C'est ce qui remet le site debout aujourd'hui. */
const PIECES_AUTO_PLAFOND_MIN = Number(process.env.PIECES_AUTO_PLAFOND_MIN) > 0
  ? Number(process.env.PIECES_AUTO_PLAFOND_MIN)
  : 60;
const piecesAutoPlafond = rateLimit({
  windowMs: 60 * 1000,
  /* Réglable sur Render sans redéploiement (PIECES_AUTO_PLAFOND_MIN) : pendant
     une attaque, on serre ; quand elle passe, on desserre. */
  max: PIECES_AUTO_PLAFOND_MIN,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: () => 'pieces-auto',
  skip: (req) => robotsVerifies.estRobotVerifie(req),
  handler: (req, res) => res
    .status(429)
    .set('Retry-After', '60')
    .type('text/plain')
    .send(t(langueAvantI18n(req), 'error.tooManyRequestsResource')),
});
app.use('/pieces-auto', journalPiecesAuto, piecesAutoLimiter, piecesAutoPlafond);

app.get('/sitemap.xml', seoController.getSitemapXml);
app.get('/sitemap-pages.xml', seoController.getSitemapPages);
app.get('/sitemap-categories.xml', seoController.getSitemapCategories);
app.get('/sitemap-categories-de.xml', seoController.getSitemapCategoriesDe);
app.get('/sitemap-products.xml', seoController.getSitemapProducts);
app.get('/sitemap-products-de.xml', seoController.getSitemapProductsDe);
app.get('/sitemap-vehicles.xml', seoController.getSitemapVehicles);
app.get('/sitemap-references.xml', seoController.getSitemapReferences);
app.get('/sitemap-blog.xml', seoController.getSitemapBlog);
app.get('/sitemap-blog-de.xml', seoController.getSitemapBlogDe);
/* Pages allemandes remises dans Google (keep-de.txt) : servi seulement quand
   la famille « de » de SEO_PRUNE retire le reste de la couche allemande. */
app.get('/sitemap-de-selection.xml', seoController.getSitemapDeSelection);
/* Sitemaps de retrait (plan de reprise SEO, action A5.6) : ils n'existent que
   pendant les huit semaines qui suivent l'allumage d'une famille de SEO_PRUNE ;
   sinon la requête continue son chemin jusqu'au 404, comme avant. */
app.get(/^\/sitemap-retraits-([a-z-]+)\.xml$/, seoController.getSitemapRetraits);
app.get('/robots.txt', seoController.getRobotsTxt);

/* Feed Google Shopping (Merchant Center). Monté avant session pour les
 * mêmes raisons que les sitemaps : pas de Set-Cookie sur la réponse, cache
 * CDN propre, pas de pollution session sur un endpoint public crawlé. */
app.get('/google-merchant-feed.xml', require('./routes/google-merchant-feed'));
/* Flux allemand pour Merchant Center (fiches gratuites Google Shopping DE).
   Séparé du français : langue, liens /de/ et port zone Europe. */
app.get('/google-merchant-feed-de.xml', require('./routes/google-merchant-feed-de'));
/* Flux Royaume-Uni (Google Shopping UK) : fiches traduites en anglais, prix
   et port tels que le paiement vers la Grande-Bretagne les facture. 404 tant
   que SITE_ANGLAIS n'est pas posé. */
app.get('/google-merchant-feed-en.xml', require('./routes/google-merchant-feed-en'));

/* /go/whatsapp — endpoint de redirect 301 vers WhatsApp wa.me.
 *
 * Pourquoi : le lien direct https://wa.me/33756875025 retournait HTTP 429
 * (rate limit WhatsApp) pour les crawlers SEO comme Semrush. Présent dans
 * le footer = sur ~700 pages, donc 700 alertes "broken external links".
 * En passant par un endpoint interne, Semrush voit un lien INTERNE 301,
 * et la requête vers wa.me n'est faite que lors du clic utilisateur réel. */
const WHATSAPP_NUMBER = '33756875025';
app.get('/go/whatsapp', (req, res) => {
  const rawText = typeof req.query.text === 'string' ? req.query.text.slice(0, 500) : '';
  // Build wa.me URL avec ou sans message pré-rempli. wa.me attend des params
  // URL-encoded standards ; on re-encode ce qu'on reçoit pour normaliser.
  const target = rawText
    ? `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(rawText)}`
    : `https://wa.me/${WHATSAPP_NUMBER}`;
  res.set('Cache-Control', 'public, max-age=86400');
  return res.redirect(301, target);
});

app.use(
  session((() => {
    const sessionOptions = {
      name: 'carpartsfrance.sid',
      secret: sessionSecret || 'dev_secret_change_me',
      proxy: isProd,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: shouldUseSecureCookie,
        maxAge: 30 * oneDayMs,
      },
    };

    const mongoUrl = typeof process.env.MONGODB_URI === 'string' ? process.env.MONGODB_URI.trim() : '';
    if (MongoStore && mongoUrl) {
      sessionOptions.store = MongoStore.create({
        mongoUrl,
        ttl: 30 * 24 * 60 * 60,
        /* Avec `rolling: true`, express-session « touche » la session à
           chaque réponse pour prolonger le cookie ; sans `touchAfter`,
           connect-mongo réécrit alors le document Mongo à CHAQUE page vue.
           Une fois par jour suffit largement pour un TTL de 30 jours. */
        touchAfter: 24 * 60 * 60,
      });
    }

    return sessionOptions;
  })())
);

app.use((req, res, next) => {
  const originalRender = res.render;
  res.render = function patchedRender(view, options, callback) {
    let locals = options;
    let cb = callback;

    if (typeof locals === 'function') {
      cb = locals;
      locals = undefined;
    }

    if (locals && typeof locals === 'object' && Object.prototype.hasOwnProperty.call(locals, 'include')) {
      delete locals.include;
    }

    if (this && this.locals && typeof this.locals === 'object' && Object.prototype.hasOwnProperty.call(this.locals, 'include')) {
      delete this.locals.include;
    }

    return originalRender.call(this, view, locals, cb);
  };

  next();
});

// Cache-buster basé sur le mtime des CSS compilés.
// Calculé au boot pour éviter un stat() à chaque requête.
const _fs = require('fs');
const _path = require('path');
function _safeMtime(relPath) {
  try { return Math.floor(_fs.statSync(_path.join(__dirname, '..', 'public', relPath)).mtimeMs); }
  catch (_) { return Date.now(); }
}
const ASSET_VERSIONS = {
  mainCss: _safeMtime('css/styles.css'),
  suiviJs: _safeMtime('js/suivi-complet.js'),
  adminCss: _safeMtime('admin/style.css'),
  adminCommandesCss: _safeMtime('admin/commandes.css'),
  adminCommandesJs: _safeMtime('js/admin-commandes.js'),
  /* Le SAV portait un numéro de version écrit à la main (?v=48) : une
     correction livrée le 01/10/2026 n'est jamais arrivée dans le navigateur de
     l'équipe, qui a gardé sept jours le fichier en cache. Le mtime du fichier
     s'en charge désormais tout seul. */
  savAdminJs: _safeMtime('js/sav-admin.js'),
  leadsHorlogeJs: _safeMtime('js/leads-horloge.js'),
  savCss: _safeMtime('css/sav.css'),
};
/* Polices servies depuis notre domaine (CSS inline + préchargements du
   gabarit) — lues une fois, voir services/policesLocales.js. */
const POLICES = require('./services/policesLocales').charger();

app.use((req, res, next) => {
  res.locals.brand = brand;
  res.locals.assetVersions = ASSET_VERSIONS;
  res.locals.polices = POLICES;
  // Helper d'embed vidéo (YouTube/Vimeo) dispo dans toutes les vues — voir
  // services/videoEmbed.js. Permet d'afficher un lecteur intégré dans la galerie
  // produit sans stocker la vidéo en base.
  res.locals.parseVideoEmbed = require('./services/videoEmbed').parseVideoEmbed;
  // Montant en centimes → « 1 234,56 € » (vues du back-office : finance, charges, commande).
  res.locals.euroCents = (cents) => {
    const n = Number(cents);
    if (!Number.isFinite(n)) return '—';
    return new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      .format(n / 100).replace(/\u202f/g, '\u00a0') + '\u00a0€';
  };
  /* Le tunnel vit sur des URLs FRANÇAISES (/panier, /commande) : `req.lang`
     y vaut toujours 'fr'. On lit donc la langue mémorisée, comme le reste du
     tunnel — sinon un acheteur allemand cherchait « Deutschland » dans une
     liste en français. */
  const _langPays = (req.lang !== 'fr' && req.lang) ? req.lang
    : (req.session && (req.session.preferredLang === 'de' || req.session.preferredLang === 'en') ? req.session.preferredLang : req.lang);
  res.locals.shippingCountryOptions = require('./config/shippingZones').countryOptionsFor(_langPays);
  /* Pays d'une adresse dans la langue du RENDU. Lue à l'affichage (pas ici) :
     le tunnel et les pages commande ne passent en allemand qu'ensuite, dans
     applyCheckoutLocale. */
  res.locals.libellePays = (pays) => require('./config/shippingZones').countryLabelFor(pays, res.locals.lang);
  /* Le paiement en plusieurs fois est-il proposé ? Exposé à TOUTES les vues :
     les mentions « 3x sans frais » vivent aussi bien sur les fiches produit que
     sur les pages véhicule, et une seule d'entre elles laissée en place
     promettrait un moyen de paiement qui n'existe plus au moment de payer. */
  res.locals.scalapayActif = require('./services/scalapay').estActif();
  /* Export Grande-Bretagne (HT, TVA britannique à la livraison) : lu à chaque requête. */
  res.locals.exportUkActif = require('./services/exportRoyaumeUni').exportActif();
  /* Popup « code promo » (partials/exit-intent.ejs) : RETIRÉ DE TOUT LE SITE
     le 30/11/2026 sur décision de Killian (il faisait fuir les clients).
     `POPUP_SORTIE_ENABLED=on` sur Render le remet, sans redéploiement — mais
     jamais sur les landings de devis, exclues dans le partiel lui-même. */
  res.locals.popupSortieActif = String(process.env.POPUP_SORTIE_ENABLED || '').trim().toLowerCase() === 'on';
  next();
});

// Catégories du menu « Catalogue » (header) — cache court dans categoryPublic.
app.use((req, res, next) => {
  require('./services/categoryPublic').getNavCategories()
    .then((cats) => { res.locals.navCategories = cats; })
    .catch(() => { res.locals.navCategories = []; })
    .finally(() => next());
});

app.use((req, res, next) => {
  const cart = req.session.cart || { items: {} };

  const currentUser = req.session.user && typeof req.session.user === 'object'
    ? req.session.user
    : null;

  const currentAdmin = req.session.admin && typeof req.session.admin === 'object'
    ? req.session.admin
    : null;

  const accountTypeFromUser = currentUser && currentUser.accountType === 'pro'
    ? 'pro'
    : currentUser && currentUser.accountType === 'particulier'
      ? 'particulier'
      : null;

  const accountTypeFromSession = req.session.accountType === 'pro' ? 'pro' : 'particulier';
  const accountType = accountTypeFromUser || accountTypeFromSession;

  /* N'écrire en session QUE si cela change quelque chose.
   *
   * Pourquoi (diagnostic du 08/2026) : cette ligne écrivait `accountType`
   * à CHAQUE requête, y compris « particulier » (la valeur par défaut) dans
   * une session encore vierge. Or `saveUninitialized: false` ne protège que
   * les sessions dans lesquelles rien n'a été écrit : dès la première page,
   * tout visiteur, robot compris, se retrouvait persisté 30 jours dans Mongo.
   * Résultat mesuré : 1 897 283 sessions, dont 92 % vides, créées au rythme
   * de 52 000 à 76 000 par jour ; et le cron horaire des paniers abandonnés
   * devait toutes les relire.
   *
   * Le défaut « particulier » se déduit déjà à la lecture (ligne ci-dessus) :
   * il n'a aucune raison d'exister en base. On n'écrit donc que « pro », ou
   * un retour à « particulier » quand la session portait autre chose. */
  if (accountType === 'pro') {
    if (req.session.accountType !== 'pro') req.session.accountType = 'pro';
  } else if (req.session.accountType !== undefined && req.session.accountType !== 'particulier') {
    req.session.accountType = 'particulier';
  }

  const cartItemCount = Object.values(cart.items).reduce(
    (sum, item) => sum + (Number(item && item.quantity) || 0),
    0
  );

  res.locals.cartItemCount = cartItemCount;
  res.locals.searchQuery = '';
  res.locals.accountType = accountType;
  res.locals.currentPath = req.originalUrl;
  res.locals.currentUser = currentUser;
  res.locals.currentAdmin = currentAdmin;
  res.locals.newsletterSuccess = req.session && req.session.newsletterSuccess ? String(req.session.newsletterSuccess) : null;
  res.locals.newsletterError = req.session && req.session.newsletterError ? String(req.session.newsletterError) : null;
  res.locals.cartFeedback = req.session && req.session.cartFeedback && typeof req.session.cartFeedback === 'object'
    ? req.session.cartFeedback
    : null;

  if (req.session) {
    delete req.session.newsletterSuccess;
    delete req.session.newsletterError;
    delete req.session.cartFeedback;
  }

  const pathOnly = typeof req.path === 'string' ? req.path : '';
  const noIndex = /^\/(admin|panier|commande|compte)(\/|$)/.test(pathOnly);
  /* En production on indexe par défaut. FORCE_NOINDEX=true permet de forcer
   * le noindex sur un environnement de prod (preview, staging déguisé en prod,
   * domaine de test). Ce check est géré plus bas (ligne ~406). */
  const isProduction = process.env.NODE_ENV === 'production';
  res.locals.metaRobots = noIndex ? 'noindex, nofollow' : (isProduction ? 'index, follow' : 'noindex, nofollow');

  if (process.env.FORCE_NOINDEX === 'true') {
    res.locals.metaRobots = 'noindex, nofollow';
    res.set('X-Robots-Tag', 'noindex, nofollow');
  }

  if (!isProduction) {
    res.set('X-Robots-Tag', 'noindex, nofollow');
  }

  if (Object.prototype.hasOwnProperty.call(res.locals, 'include')) {
    delete res.locals.include;
  }

  next();
});

app.use(async (req, res, next) => {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    res.locals.siteSettings = dbConnected
      ? await siteSettings.getSiteSettingsMergedWithFallback()
      : siteSettings.buildEnvFallback();
  } catch (err) {
    res.locals.siteSettings = siteSettings.buildEnvFallback();
  }

  next();
});

/* Routes SEO publiques (sitemap.xml, sitemap-*.xml, robots.txt) et /media
   déclarées plus haut, avant compression + le middleware session. */

const staticOptions = isProd
  ? { maxAge: '7d', etag: true }
  : undefined;

app.use(express.static(path.join(__dirname, '..', 'public'), staticOptions));

// SAV : exposition statique des PDF de rapports et docs uploadés
app.use('/uploads/sav-reports', express.static(path.join(__dirname, '..', '..', 'uploads', 'sav-reports')));
app.use('/uploads/sav', express.static(path.join(__dirname, '..', '..', 'uploads', 'sav')));

/* Suivi des visiteurs (services/suiviComplet.js, back-office → « Suivi des
   visiteurs »). Sans SUIVI_COMPLET : rien n'est monté, aucun cookie ni script.
   En ligne (SUIVI_COMPLET=accord, render.yaml) : seulement les visiteurs qui
   acceptent « Mesure d'audience » dans le bandeau cookies (sans le texte
   tapé), et les navigateurs testeurs. Après les fichiers statiques (qui ne
   sont donc pas notés), avec son propre limiteur. Corps lu en octets : texte
   JSON, ou gzip avec ?z=1 — express.json ne le touche pas. */
const suiviComplet = require('./services/suiviComplet');
app.locals.suiviCompletActif = suiviComplet.estActif();
app.locals.suiviCompletMode = suiviComplet.mode();
app.locals.suiviRetentionJours = Number(process.env.SUIVI_RETENTION_JOURS) || 30;
if (suiviComplet.estActif()) {
  const suiviCompletController = require('./controllers/suiviCompletController');
  const limiteurSuivi = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });
  app.get('/suivi/rrweb.js', suiviCompletController.getRrweb);
  app.get('/suivi/testeur/:cle', limiteurSuivi, suiviCompletController.getDevenirTesteur);
  app.get('/suivi/arreter', suiviCompletController.getArreterTesteur);
  app.post('/api/suivi/collect', limiteurSuivi, express.raw({ type: () => true, limit: isProd ? '5mb' : '30mb' }), suiviCompletController.postCollecte);
  app.use(suiviComplet.middleware);
  if (process.env.NODE_ENV !== 'test') {
    const qui = { tous: 'tous les visiteurs', testeurs: 'navigateurs testeurs seulement', accord: 'visiteurs qui acceptent la mesure d’audience, et testeurs' }[suiviComplet.mode()];
    console.log(`[suivi] Suivi des visiteurs ACTIF (${qui}) — /admin/suivi`);
  }
}

// ── Anti-scraping : limiteur de débit du site public ───────────────────────
// Garde-fou anti-flood/abus par IP. Les assets statiques ci-dessus ne comptent
// PAS (servis avant ce point) : seules les pages + API sont comptées, donc la
// limite reflète des vraies pages vues. Volontairement GÉNÉREUX pour ne jamais
// gêner un visiteur réel, même derrière un NAT d'entreprise/mobile. On épargne
// le back-office (usage intensif) et les moteurs de recherche légitimes (SEO).
// NB : coupe les bursts agressifs, pas un scraper LENT — pour ça, Cloudflare.
//
// AdsBot-Google, Storebot-Google et Google-InspectionTool ne contiennent PAS
// « googlebot » : ils passaient sous la limite. Or AdsBot contrôle les pages
// d'arrivée des annonces (un 429 = « destination inaccessible » côté Ads),
// Storebot les fiches Shopping, et Google compte tout 429 comme une erreur
// serveur (plan de reprise SEO du 14/09/2026, action A4.3). Même règle que
// pour Googlebot : exemptés sur leur User-Agent.
const publicSiteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    const p = (req.path || '').toLowerCase();
    if (p.startsWith('/admin') || p.startsWith('/comptable') || p.startsWith('/media') || p.startsWith('/uploads')) return true;
    const ua = (req.headers['user-agent'] || '').toLowerCase();
    return /googlebot|adsbot-google|storebot-google|google-inspectiontool|bingbot|slurp|duckduckbot|applebot|yandexbot|facebookexternalhit|twitterbot|linkedinbot/.test(ua);
  },
  /* Le toast d'ajout au panier lit `error` dans la réponse JSON ; un corps
     text/plain le faisait tomber sur son repli écrit en dur. On répond donc en
     JSON quand l'appel en demande, et dans la langue du visiteur — ce limiteur
     s'exécute AVANT le middleware i18n, d'où la lecture directe. */
  handler: (req, res) => {
    const message = t(langueAvantI18n(req), 'error.tooManyRequests');
    if (attendDuJson(req)) return res.status(429).json({ ok: false, error: message });
    return res.status(429).type('text/plain').send(message);
  },
});
app.use(publicSiteLimiter);

// WordPress -> Node.js 301 redirects (SEO migration)
app.use(wpRedirects);

// i18n: language detection from URL prefix (/en/)
app.use(i18nMiddleware);

// Capture gclid + UTM sur les pages HTML — alimente session, cookies first-party
// (90j) et la collection AttributionTouch. Doit s'exécuter avant les routers.
app.use(captureAttribution);

// Analytics tracking endpoint (public, no auth)
app.post('/api/analytics/track', analyticsController.postTrackEvent);
// Bandeau cookies : provenance de la visite enregistrée au moment où le
// visiteur accepte « Publicité », effacée s'il retire son accord.
app.post('/api/consentement/provenance', captureAttribution.postProvenance);

// SAV API (REST JSON)
app.use('/api/sav', savApi.publicRouter);
// API "agent" SAV (clé Bearer dédiée) — montée AVANT l'adminRouter qui applique
// globalement requireAdminToken, pour que /admin/api/sav/agent ait sa propre auth.
app.use('/admin/api/sav/agent', require('./routes/api/savAgent'));
app.use('/admin/api/sav', savApi.adminRouter);

// Blog API : import server-to-server depuis URL markdown (Bearer token)
// Endpoint : POST /api/blog/import-from-url
app.use('/api/blog', require('./routes/api/blogImport'));

// Devis moteurs API publique : webhook Mollie acompte + pixel tracking email
app.use('/api/devis-moteurs', require('./routes/api/engineQuote'));

// Devis instantané : plaque -> code moteur (API) -> offres occasion + reman
app.use('/api/devis-instantane', require('./routes/api/instantQuote'));

// Lien court de marque pour le SMS de devis : /d/<shortCode> → vue trackée + PDF
app.get('/d/:code', require('./controllers/engineQuotePublicController').getShortDevisLink);

// Page de retour après paiement Mollie de l'acompte devis moteur (redirectUrl).
// Mollie y renvoie le client pour TOUS les cas (payé/annulé/expiré) → doit
// exister, sinon 404 d'Autoliva après chaque clic sur le lien de paiement.
app.get('/devis/merci', require('./controllers/engineQuotePublicController').getDevisMerci);

// SAV — fichiers stockés en MongoDB (GridFS), avec auth contextuelle
app.use('/sav-files', require('./routes/savFiles'));

// i18n SAV : injecte tSav() et savLocale dans toutes les vues
const i18nSav = require('./services/i18nSav');
app.use(i18nSav.middleware());

/* Politique d'indexation (plan de reprise SEO du 14/09/2026, action A5) :
   410 sur les articles retirés, noindex (balise ET en-tête) sur les familles
   citées dans SEO_PRUNE — blog, /reference, /pieces-auto, /de. Les fiches
   produit se décident dans leur contrôleur, sur l'_id. SEO_PRUNE absent : ce
   middleware ne fait rien. Voir services/seoIndexPolicy.js. Avant baseRequise :
   un 410 n'a pas besoin de la base. */
app.use(require('./services/seoIndexPolicy').middleware);
/* Couche anglaise : noindex tant que EN_INDEXABLE n'est pas posé, et contenu
   non relu jamais indexé (services/politiqueAnglais.js). */
app.use(require('./services/politiqueAnglais').middleware);

/* Base de données indisponible : 503 + Retry-After sur les fiches, le blog,
   /pieces-auto, /reference et /categorie (et leurs pages allemandes), plutôt
   qu'un 404, une redirection ou une fiche de démonstration que Google
   prendrait au mot. Plan de reprise SEO du 14/09/2026, action A4.4. */
app.use(require('./middlewares/baseRequise'));

// French routes (default)
app.use('/', indexRouter);
app.use('/blog', blogRouter);
app.use('/categorie', categoriesRouter);
app.use('/pieces-auto', require('./routes/vehicleLanding'));
app.get('/reference/:ref', require('./controllers/referenceLandingController').getReferenceLanding);
app.use('/rechercher', searchRouter);
app.use('/produits', productsRouter);
app.use('/panier', cartRouter);
app.use('/newsletter', newsletterRouter);
app.use('/commande', checkoutRouter);
app.use('/legal', legalRouter);
app.use('/compte', accountRouter);
app.use('/admin', adminRouter);
app.use('/comptable', comptableRouter);

/* Landing ANGLAISE « DSG7 mechatronic » (test Pays-Bas / Belgique, nov. 2026).
 * Page autonome, rédigée en anglais de bout en bout (pas une traduction
 * partielle du site) : déclarée AVANT le 301 /en/* ci-dessous. */
const dsg7MechatronicEnController = require('./controllers/dsg7MechatronicEnController');
app.get(['/en/dsg7-mechatronic', '/en/dsg7-mechatronic/'], dsg7MechatronicEnController.getLanding);
app.post('/en/dsg7-mechatronic/quote', dsg7MechatronicEnController.postQuote);

/* /en/ a été désactivé : la traduction du contenu produit/blog n'était que
 * partielle et créait du contenu dupliqué quasi-identique au FR (locale dict
 * ~30% traduit, sitemap ne contenait pas les /en/, hreflang incohérents).
 * Plutôt qu'une "version anglaise factice", on redirige tout /en/* vers
 * l'équivalent FR avec un 301. Quand on aura une vraie traduction complète
 * (et un budget pour la maintenir), on ré-activera proprement.
 *
 * Garde en tête : Google a peut-être déjà indexé certaines URLs /en/ ; le 301
 * leur signale la consolidation vers FR sans perte de PageRank. */
/* Réactivée en décembre 2026 avec une traduction complète de l'interface,
 * DERRIÈRE l'interrupteur SITE_ANGLAIS (config/langues.js) : tant qu'il n'est
 * pas posé, ce 301 reste en place exactement comme avant. Allumé, la requête
 * passe ici sans être touchée et atteint les routeurs /en plus bas. */
app.use('/en', (req, res, next) => {
  if (require('./config/langues').langueActive('en')) return next();
  const targetPath = req.originalUrl.replace(/^\/en(\/|$)/, '/') || '/';
  res.redirect(301, targetPath);
});

/* /pt et /es : versions linguistiques jamais réellement traduites en migration
 * carpartsfrance.fr → autoliva.com. On consolide tout vers le FR avec un 301
 * (même rationale que /en au-dessus). À ré-activer si on relance des
 * traductions complètes plus tard. */
app.use('/pt', (req, res) => {
  const targetPath = req.originalUrl.replace(/^\/pt(\/|$)/, '/') || '/';
  res.redirect(301, targetPath);
});

app.use('/es', (req, res) => {
  const targetPath = req.originalUrl.replace(/^\/es(\/|$)/, '/') || '/';
  res.redirect(301, targetPath);
});

/* ─── Versions allemandes (Phase 1 internationalisation) ──────────────────
 *
 * Pour l'instant, seul le blog est exposé en DE (autres pages = redirect FR).
 * Quand on étendra (produits, catégories...), on ajoutera les routers ici
 * AVANT le catchall app.use('/de', redirectToFr) ci-dessous.
 *
 * Les articles traduits sont stockés dans BlogPost.localizations.de et
 * exposés via blogDeController qui réutilise les vues blog/show.ejs
 * en swapant title/excerpt/contentHtml/seo. */
app.use('/de/blog', require('./routes/blogDe'));

/* Fiches produit en allemand (détail) — calque sur le contrôleur FR.
 * Déclaré AVANT le catchall /de pour avoir la priorité. */
app.use('/de/produits', require('./routes/productsDe'));

/* Pages catégorie en allemand (détail) — calque sur getCategory. */
app.use('/de/categorie', require('./routes/categoriesDe'));

/* Pages légales allemandes — MÊME contrôleur, lang-aware : il sert la version
 * traduite si elle existe, et redirige vers le français sinon. Le pied de page
 * allemand pointait vers /de/legal/… depuis toujours ; ces URLs tombaient
 * dans le catchall et renvoyaient un document français sous une étiquette
 * allemande (« Impressum », « AGB »). */
app.use('/de/legal', require('./routes/legal'));

/* Page de recherche allemande — MÊME contrôleur, lang-aware. La loupe du
 * header et l'onglet « Suchen » de la barre mobile pointent vers
 * /de/rechercher sur CHAQUE page allemande : sans routeur, elles tombaient
 * dans le catchall, ramenaient la page française et faisaient basculer tout
 * le reste de la commande en français. */
app.use('/de/rechercher', require('./routes/search'));

/* Accueil allemand (/de) — MÊME contrôleur que la home FR, lang-aware
 * (hero DE, produits vedette + catégories localisés, libellés via t()).
 * Déclaré AVANT le catchall /de. */
app.get(['/de', '/de/'], require('./controllers/homeController').getHome);

/* Contact + devis en allemand — MÊME contrôleur (lang-aware via req.lang).
 * Les formulaires postent vers /de/contact|/de/devis pour rester en DE. */
const deContactController = require('./controllers/contactController');
app.get('/de/contact', deContactController.getContactPage);
app.post('/de/contact', deContactController.postContact);
app.get('/de/devis', (req, res, next) => {
  req.query = { ...(req.query || {}), type: 'devis' };
  return deContactController.getContactPage(req, res, next);
});
app.post('/de/devis', (req, res, next) => {
  req.body = { ...(req.body || {}), mode: 'devis', subject: 'devis' };
  return deContactController.postContact(req, res, next);
});

/* Catchall /de pour tout ce qui n'est pas encore traduit → redirect FR.
 * Comportement temporaire jusqu'à ce qu'on traduise produits/catégories. */
app.use('/de', (req, res) => {
  const targetPath = req.originalUrl.replace(/^\/de(\/|$)/, '/') || '/';
  // 301 (permanent) : consolide le PageRank côté FR. Les routes /de/blog
  // ci-dessus sont déclarées AVANT ce catchall, donc le blog DE reste
  // accessible. Quand on ajoutera des produits/catégories DE, on déclarera
  // simplement leur router au-dessus, ils auront la priorité sur ce 301.
  /* …mais la redirection ne doit PAS coûter la langue. Le menu allemand pointe
     vers /de/rechercher (la loupe mobile et l'onglet « Suchen »), /de/moteurs
     et /de/notre-histoire : trois URL sans routeur DE. Le 301 amenait sur la
     page française, dont le GET remettait `preferredLang = 'fr'` — et le
     panier, le paiement, Order.lang puis les e-mails d'un acheteur allemand
     repassaient en français d'un simple clic sur la loupe. On garde donc la
     langue dans la cible (?lang=de, que le middleware i18n sait lire).
     Jamais pour un ROBOT : Googlebot doit voir l'URL française nue, sans
     paramètre à explorer ni à indexer. */
  res.redirect(301, redirectionFrGardantLaLangue(req, targetPath));
});


/* ─── Versions anglaises (anglais britannique, marché UK / Irlande) ────────
 *
 * MÊMES routeurs et MÊMES contrôleurs que l'allemand : le middleware i18n pose
 * req.lang='en' d'après le préfixe /en, et chaque contrôleur superpose
 * localizations.en (301 vers le français quand la page n'est pas traduite).
 * Les mots du chemin restent français (/en/produits/<slug anglais>) comme sous
 * /de : tous les liens du site se construisent avec langPrefix.
 *
 * Toute la couche /en est en noindex tant que EN_INDEXABLE n'est pas posé
 * (services/politiqueAnglais.js) : elle sert les visiteurs et les annonces,
 * pas Google, tant que personne ne l'a relue. */
app.use('/en/blog', require('./routes/blogDe'));
app.use('/en/produits', require('./routes/productsDe'));
app.use('/en/categorie', require('./routes/categoriesDe'));
app.use('/en/legal', require('./routes/legal'));
app.use('/en/rechercher', require('./routes/search'));
app.get(['/en', '/en/'], require('./controllers/homeController').getHome);
app.get('/en/contact', deContactController.getContactPage);
app.post('/en/contact', deContactController.postContact);
app.get('/en/devis', (req, res, next) => {
  req.query = { ...(req.query || {}), type: 'devis' };
  return deContactController.getContactPage(req, res, next);
});
app.post('/en/devis', (req, res, next) => {
  req.body = { ...(req.body || {}), mode: 'devis', subject: 'devis' };
  return deContactController.postContact(req, res, next);
});

/* Catchall /en : page pas encore traduite → la page française, en gardant
 * l'anglais pour le tunnel (?lang=en), jamais pour un robot. */
app.use('/en', (req, res) => {
  const targetPath = req.originalUrl.replace(/^\/en(\/|$)/, '/') || '/';
  res.redirect(301, redirectionFrGardantLaLangue(req, targetPath));
});

app.use((req, res) => {
  /* Le <title> doit suivre la langue de la page : une 404 servie sous /de
     affichait un titre français au-dessus d'un corps allemand. */
  res.status(404).render('errors/404', {
    title: t(req.lang || 'fr', 'error.404.title'),
  });
});

app.use((err, req, res, next) => {
  console.error(err);

  res.status(500).render('errors/500', {
    title: t(req.lang || 'fr', 'error.500.title'),
  });
});

module.exports = app;
/* Pour les tests : la langue et le format de réponse des limiteurs, qui
   s'exécutent AVANT le middleware i18n. */
module.exports.__limiteurs = { langueAvantI18n, attendDuJson };
