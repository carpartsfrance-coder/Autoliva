'use strict';

/* Flux Google Merchant ROYAUME-UNI — /google-merchant-feed-en.xml
 *
 * Même construction que le flux allemand (routes/google-merchant-feed-de.js),
 * avec ce que la vente vers la Grande-Bretagne change :
 *
 *   — titre et lien anglais : `localizations.en`, /en/produits/<slug-en>-<id> ;
 *     les fiches non traduites sont EXCLUES (Merchant refuse une page
 *     française sous un flux anglais) ;
 *   — `g:shipping` pays GB au prix de la zone « royaumeuni » (repli Europe),
 *     calculé par le même code que le panier ;
 *   — PRIX : quand l'export est actif (EXPORT_UK_ACTIF=1), le paiement vers la
 *     Grande-Bretagne retire la TVA française de la pièce (fiche « TVA
 *     récupérable ») et du port : le flux annonce ce que le client paie
 *     vraiment, calculé par le même reverseCharge.applyReverseCharge que le
 *     paiement. Export éteint : prix TTC, comme le panier ;
 *   — exclus : marchandise ≤ 135 £ (refusée au paiement, services/
 *     exportRoyaumeUni.js) et, tant que FLUX_UK_AVEC_CONSIGNE n'est pas posé,
 *     les échanges standard : l'ancienne pièce revient du Royaume-Uni en
 *     passant la douane, ce qui n'est pas encore validé.
 *
 * Les prix restent en euros, comme sur la page et au paiement : Merchant
 * Center les convertit à l'affichage (conversion de devise).
 */

const mongoose = require('mongoose');
const Product = require('../models/Product');
const { normalizeProduct } = require('../controllers/productController');
const claimFilter = require('../services/claimFilter');
const scalapay = require('../services/scalapay');
const { t } = require('../services/i18n');
const { chargerTarifsPort, dernierChangementTarifs, PORT_DE_REPLI_CENTS } = require('../services/shippingPricing');
const flux = require('../services/fluxMerchant');
const mediaStorage = require('../services/mediaStorage');
const reverseCharge = require('../services/reverseCharge');
const exportRoyaumeUni = require('../services/exportRoyaumeUni');
const langues = require('../config/langues');

const ZONE = 'royaumeuni';
const PAYS = 'GB';
const CACHE_TTL_MS = 3 * 60 * 60 * 1000;

const CHAMPS = [
  '_id', 'name', 'slug', 'sku', 'description', 'shortDescription', 'priceCents', 'inStock', 'stockQty',
  'imageUrl', 'galleryUrls', 'galleryTypes', 'category', 'brand', 'badges', 'specs', 'serviceType', 'consigne',
  'shippingDelayText', 'shippingClassId', 'warranty', 'compatibility', 'compatibleReferences', 'engineCode',
  'vatRecoverable',
  'localizations.en.name', 'localizations.en.description', 'localizations.en.shortDescription',
  'localizations.en.slug', 'localizations.en.shippingDelayText', 'localizations.en.translatedAt',
].join(' ');

/** Fiches publiées ET traduites. Base déconnectée : BASE_INDISPONIBLE (503). */
async function chargerProduits() {
  if (mongoose.connection.readyState !== 1) throw flux.baseIndisponible();
  return Product.find({
    isPublished: { $ne: false },
    'localizations.en.translatedAt': { $ne: null },
  })
    .select(CHAMPS)
    .lean();
}

/** Usage des images sur TOUTES les fiches publiées, traduites ou non. */
async function chargerUsagesImages() {
  if (mongoose.connection.readyState !== 1) return new Map();
  const docs = await Product.find({ isPublished: { $ne: false } }).select('imageUrl galleryUrls galleryTypes').lean();
  return flux.compterUsagesImages(docs);
}

async function chargerTarifs() {
  if (mongoose.connection.readyState !== 1) return null;
  return chargerTarifsPort();
}

function avecConsigne(env = process.env) {
  return String((env && env.FLUX_UK_AVEC_CONSIGNE) || '').trim() === '1';
}

/** Prix payés par un client livré en Grande-Bretagne, pièce seule :
 *  { articleCents, portCents }. Même calcul que la page de paiement. */
function prixGrandeBretagne(doc, portTtcCents) {
  const prixCents = Math.max(0, Math.round(Number(doc.priceCents) || 0));
  const port = Math.max(0, Math.round(Number(portTtcCents) || 0));
  if (!exportRoyaumeUni.exportActif()) return { articleCents: prixCents, portCents: port };
  const c = reverseCharge.applyReverseCharge(
    [{ unitPriceCents: prixCents, quantity: 1, lineTotalCents: prixCents, vatRecoverable: doc.vatRecoverable === true }],
    port
  );
  return { articleCents: c.itemsTotalHtCents, portCents: c.shippingHtCents };
}

function article({ fiche, en, images, titre, ctx, doc }, { tarifs }) {
  const id = String(fiche._id);
  const etat = flux.etatDuProduit(fiche);
  const marque = flux.marqueGoogle(fiche);
  const mpn = flux.mpnFiable(fiche, marque);
  const liens = flux.imagesPourFlux(images, String(en.name || '').trim());
  const classe = tarifs ? tarifs.classeRetenue(fiche, ZONE) : null;
  const portTtcCents = tarifs ? tarifs.portDomicileCents(fiche, ZONE) : PORT_DE_REPLI_CENTS;
  const prix = prixGrandeBretagne(doc, portTtcCents);
  const preparation = flux.delaisPreparation(fiche, { classe, textes: [fiche.shippingDelayText, en.shippingDelayText], pays: PAYS });
  const transport = flux.delaisTransport(fiche, { classe, pays: PAYS });
  return {
    id,
    title: titre,
    /* Textes ANGLAIS uniquement : localizeProduct retomberait sur le
       français quand la traduction d'un champ manque. */
    description: flux.descriptionDuFlux({
      fiche,
      description: claimFilter.filtrer(String(en.description || ''), ctx),
      courte: claimFilter.filtrer(String(en.shortDescription || ''), ctx),
      lang: 'en',
      titre,
      etat,
    }),
    link: `${flux.BASE}/en/produits/${encodeURIComponent(en.slug || fiche.slug || id)}-${id}`,
    image_link: liens[0],
    additional_image_link: liens.slice(1),
    availability: 'in_stock',
    price: flux.prixXml(prix.articleCents),
    condition: etat,
    brand: marque,
    mpn,
    identifier_exists: mpn ? null : 'no',
    google_product_category: flux.categorieGoogle(fiche),
    product_type: typeof fiche.category === 'string' ? fiche.category.trim() : '',
    shipping: {
      country: PAYS,
      service: t('en', 'shipping.homeTitle'),
      price: flux.prixXml(prix.portCents),
      min_handling_time: preparation.min,
      max_handling_time: preparation.max,
      min_transit_time: transport.min,
      max_transit_time: transport.max,
    },
    min_handling_time: preparation.min,
    max_handling_time: preparation.max,
  };
}

/** Fiches traduites (lean) → articles + bilan. */
function construireArticles(docs, { tarifs = null, usagesImages = new Map(), scalapayActif = false, mediasAbsents = new Set() } = {}) {
  const bilan = flux.nouveauBilan();
  const candidats = [];
  const exportActif = exportRoyaumeUni.exportActif();
  const seuil = exportRoyaumeUni.seuilCents();
  const garderConsigne = avecConsigne();
  for (const doc of Array.isArray(docs) ? docs : []) {
    const en = (doc.localizations && doc.localizations.en) || {};
    const nomEn = String(en.name || '').trim();
    if (!nomEn) continue; // pas de titre anglais : la fiche n'est pas traduite
    bilan.fiches += 1;
    const images = flux.imagesDeLaFiche(doc).filter((u) => !mediaStorage.estMediaAbsent(u, mediasAbsents));
    const fiche = normalizeProduct(doc);
    const motifs = flux.motifsSansTexte(fiche, {
      images,
      usagesImages,
      textesDelai: [fiche.shippingDelayText, en.shippingDelayText],
      exclureConsigneEncaissee: false,
    });
    if (!garderConsigne && doc.consigne && doc.consigne.enabled === true) motifs.push(flux.MOTIF.CONSIGNE_UK);
    /* Seuil des 135 £ : marchandise HT, comme exportRoyaumeUni.regimeRoyaumeUni. */
    if (exportActif && prixGrandeBretagne(doc, 0).articleCents <= seuil) motifs.push(flux.MOTIF.SOUS_SEUIL_UK);
    if (motifs.length) {
      bilan.exclus[motifs[0]] += 1;
      continue;
    }
    const ctx = claimFilter.contexteFiche(fiche, { scalapayActif });
    const affichee = {
      ...fiche,
      description: claimFilter.filtrer(fiche.description, ctx),
      shortDescription: claimFilter.filtrer(fiche.shortDescription, ctx),
    };
    const titre = flux.titreDuFlux(nomEn, ctx);
    const motifsTextes = flux.motifsDesTextes(affichee, { titre });
    if (motifsTextes.length) {
      bilan.exclus[motifsTextes[0]] += 1;
      continue;
    }
    candidats.push({ fiche: affichee, en, images, titre, ctx, doc });
  }
  const items = flux.exclureTitresDupliques(candidats, bilan).map((c) => article(c, { tarifs }));
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  bilan.articles = items.length;
  return { items, bilan };
}

function construireXml(items) {
  const l = [];
  l.push('<?xml version="1.0" encoding="UTF-8"?>');
  l.push('<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">');
  l.push('  <channel>');
  l.push('    <title>Autoliva — Google Merchant Feed (United Kingdom)</title>');
  l.push(`    <link>${flux.BASE}/en</link>`);
  l.push('    <description>Reconditioned, used and tested car parts</description>');
  l.push(`    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>`);
  for (const it of items) l.push(...flux.articleXml(it));
  l.push('  </channel>');
  l.push('</rss>');
  return l.join('\n');
}

let cache = { xml: null, builtAt: 0 };
let enCours = null;
let dernierBilan = null;

/* Le cache mémoire ne doit pas survivre à un changement de tarif : Killian a
   posé trois prix Europe en base et le flux a continué de servir l'ancien
   port pendant des heures, jusqu'au prochain redémarrage — que Render n'a
   pas déclenché pour un commit vide. Merchant Center compare le port du flux
   au panier : servir un port périmé, c'est se faire refuser le flux. On lit
   donc la date de la dernière classe ou catégorie modifiée (quelques dizaines
   de documents, négligeable) et on reconstruit si elle est postérieure au
   cache. */
async function tarifsModifiesDepuis(instant) {
  if (mongoose.connection.readyState !== 1) return false;
  try {
    return (await dernierChangementTarifs()) > instant;
  } catch (e) {
    return false;
  }
}

async function construireAvecCache() {
  if (cache.xml && Date.now() - cache.builtAt < CACHE_TTL_MS && !(await tarifsModifiesDepuis(cache.builtAt))) {
    return cache.xml;
  }
  if (enCours) return enCours;
  enCours = (async () => {
    const docs = await module.exports.chargerProduits();
    const [usagesImages, tarifs] = await Promise.all([chargerUsagesImages(), chargerTarifs()]);
    const mediasAbsents = await mediaStorage.idsAbsents(
      docs.flatMap((d) => [d.imageUrl, ...(Array.isArray(d.galleryUrls) ? d.galleryUrls : [])])
    );
    const { items, bilan } = construireArticles(docs, { tarifs, usagesImages, mediasAbsents, scalapayActif: scalapay.estActif() });
    module.exports.journaliser(flux.resumerBilan('google-merchant-feed-en', bilan));
    const xml = construireXml(items);
    cache = { xml, builtAt: Date.now() };
    dernierBilan = bilan;
    return xml;
  })();
  try { return await enCours; } finally { enCours = null; }
}

module.exports = async function googleMerchantFeedEn(req, res) {
  /* Site anglais éteint : /en repart en 301 vers le français, les liens du
     flux ne mèneraient à aucune page anglaise. */
  if (!langues.langueActive('en')) {
    res.removeHeader('Set-Cookie');
    res.status(404).set('Content-Type', 'text/plain; charset=utf-8').send('Not found');
    return;
  }
  try {
    const xml = await construireAvecCache();
    res.removeHeader('Set-Cookie');
    res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.send(xml);
  } catch (err) {
    res.removeHeader('Set-Cookie');
    if (err && err.code === flux.CODE_BASE_INDISPONIBLE) {
      res.status(503).set({ 'Retry-After': '120', 'Content-Type': 'text/plain; charset=utf-8' }).send('Database unavailable, try again later');
      return;
    }
    console.error('[google-merchant-feed-en] error:', err);
    res.status(500).set('Content-Type', 'text/plain').send('Feed generation failed');
  }
};

module.exports.chargerProduits = chargerProduits;
module.exports.construireArticles = construireArticles;
module.exports.construireXml = construireXml;
module.exports.construireAvecCache = construireAvecCache;
module.exports.journaliser = (ligne) => console.log(ligne); // eslint-disable-line no-console
module.exports.dernierBilan = () => dernierBilan;
module.exports._invalidateCache = () => { cache = { xml: null, builtAt: 0 }; };
