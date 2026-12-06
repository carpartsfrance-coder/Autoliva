'use strict';

/**
 * Avis produits (saisis dans le back-office) — lecture pour la fiche publique,
 * validation de la saisie admin. Voir models/ProductReview.js pour les règles.
 */

const mongoose = require('mongoose');
const ProductReview = require('../models/ProductReview');
const Order = require('../models/Order');

/* Nombre d'avis affichés (et balisés) sur la fiche. La note moyenne, elle,
   compte TOUS les avis publiés. */
const MAX_AVIS_FICHE = 30;
/* Google ne lit pas plus de quelques avis individuels : on en balise 10. */
const MAX_AVIS_JSONLD = 10;

const VIDE = Object.freeze({ count: 0, moyenne: null, avis: [] });

/**
 * Avis publiés d'une fiche : { count, moyenne (1 décimale), avis[] }.
 * Ne lève jamais : sans base ou en cas d'erreur, la fiche s'affiche sans avis.
 */
async function pourFiche(productId) {
  try {
    if (mongoose.connection.readyState !== 1) return VIDE;
    if (!productId || !mongoose.Types.ObjectId.isValid(String(productId))) return VIDE;
    const id = new mongoose.Types.ObjectId(String(productId));
    const [stats, avis] = await Promise.all([
      ProductReview.aggregate([
        { $match: { productId: id, publie: true } },
        { $group: { _id: null, count: { $sum: 1 }, moyenne: { $avg: '$note' } } },
      ]),
      ProductReview.find({ productId: id, publie: true })
        .sort({ date: -1, _id: -1 })
        .limit(MAX_AVIS_FICHE)
        .select('auteur ville vehicule note titre texte date achatVerifie')
        .lean(),
    ]);
    const s = stats && stats[0];
    if (!s || !s.count) return VIDE;
    return { count: s.count, moyenne: Math.round(s.moyenne * 10) / 10, avis };
  } catch (err) {
    console.error('[avis-produits] lecture :', err && err.message);
    return VIDE;
  }
}

function isoDate(d) {
  const x = d ? new Date(d) : null;
  return x && !Number.isNaN(x.getTime()) ? x.toISOString().slice(0, 10) : undefined;
}

/** Blocs JSON-LD `aggregateRating` + `review` (undefined sans avis). */
function jsonLd(resume) {
  if (!resume || !resume.count) return { aggregateRating: undefined, review: undefined };
  return {
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: String(resume.moyenne),
      reviewCount: String(resume.count),
      bestRating: '5',
      worstRating: '1',
    },
    review: resume.avis.slice(0, MAX_AVIS_JSONLD).map((a) => ({
      '@type': 'Review',
      author: { '@type': 'Person', name: a.auteur },
      datePublished: isoDate(a.date),
      name: a.titre || undefined,
      reviewBody: a.texte,
      reviewRating: { '@type': 'Rating', ratingValue: String(a.note), bestRating: '5', worstRating: '1' },
    })),
  };
}

function texte(v, max) {
  return (typeof v === 'string' ? v : '').trim().slice(0, max);
}

/**
 * Valide la saisie du formulaire admin. Renvoie { ok, valeurs, erreur }.
 * `valeurs` est toujours rempli, pour réafficher le formulaire tel quel.
 */
async function validerSaisie(body) {
  const b = body || {};
  const valeurs = {
    productId: texte(b.productId, 40),
    auteur: texte(b.auteur, 60),
    ville: texte(b.ville, 60),
    vehicule: texte(b.vehicule, 80),
    note: Number.parseInt(b.note, 10),
    titre: texte(b.titre, 120),
    texte: texte(b.texte, 3000),
    date: texte(b.date, 10),
    commandeNumero: texte(b.commandeNumero, 40),
    publie: b.publie != null && b.publie !== 'off' && b.publie !== 'false',
  };
  const ko = (erreur) => ({ ok: false, valeurs, erreur });

  if (!mongoose.Types.ObjectId.isValid(valeurs.productId)) return ko('Choisissez le produit concerné.');
  const Product = require('../models/Product');
  const produit = await Product.findById(valeurs.productId).select('_id name').lean();
  if (!produit) return ko('Produit introuvable.');
  if (!valeurs.auteur) return ko('Indiquez le nom du client (prénom + initiale suffit).');
  if (!(valeurs.note >= 1 && valeurs.note <= 5)) return ko('Choisissez une note de 1 à 5 étoiles.');
  if (!valeurs.texte) return ko("Collez le texte de l'avis.");

  let date = new Date();
  if (valeurs.date) {
    date = new Date(`${valeurs.date}T12:00:00`);
    if (Number.isNaN(date.getTime())) return ko('Date invalide.');
    if (date.getTime() > Date.now() + 24 * 3600 * 1000) return ko("La date de l'avis ne peut pas être dans le futur.");
  }

  let orderId = null;
  let achatVerifie = false;
  if (valeurs.commandeNumero) {
    const order = await Order.findOne({ number: valeurs.commandeNumero }).select('_id items.productId').lean();
    if (!order) return ko(`Commande « ${valeurs.commandeNumero} » introuvable. Laissez le champ vide si vous n'avez pas le numéro.`);
    const contient = (order.items || []).some((it) => it && it.productId && String(it.productId) === String(produit._id));
    if (!contient) return ko(`La commande ${valeurs.commandeNumero} ne contient pas ce produit : impossible de l'afficher en « Achat vérifié ».`);
    orderId = order._id;
    achatVerifie = true;
  }

  return {
    ok: true,
    valeurs,
    doc: {
      productId: produit._id,
      auteur: valeurs.auteur,
      ville: valeurs.ville,
      vehicule: valeurs.vehicule,
      note: valeurs.note,
      titre: valeurs.titre,
      texte: valeurs.texte,
      date,
      commandeNumero: valeurs.commandeNumero,
      orderId,
      achatVerifie,
      publie: valeurs.publie,
    },
    produit,
  };
}

module.exports = { pourFiche, jsonLd, validerSaisie, MAX_AVIS_FICHE };
