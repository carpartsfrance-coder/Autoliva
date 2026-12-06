'use strict';

/**
 * Avis produits (admin) — saisie à la main des avis clients affichés sur les
 * fiches et balisés pour les étoiles Google.
 *
 *   GET  /admin/avis-produits                 liste (?produit=<id> pour filtrer)
 *   GET  /admin/avis-produits/nouveau         formulaire vide (?produit=<id> présélectionne)
 *   POST /admin/avis-produits                 création
 *   GET  /admin/avis-produits/:id             modification
 *   POST /admin/avis-produits/:id             enregistrement
 *   POST /admin/avis-produits/:id/publication afficher / masquer
 *   POST /admin/avis-produits/:id/supprimer   suppression
 */

const mongoose = require('mongoose');
const ProductReview = require('../models/ProductReview');
const Product = require('../models/Product');
const productReviews = require('../services/productReviews');
const { buildProductPublicPath } = require('../services/productPublic');

function adminName(req) {
  const a = (req && req.session && req.session.admin) || {};
  return a.displayName || a.name || a.email || 'Admin';
}

function dbOk() {
  return mongoose.connection.readyState === 1;
}

function dateInput(d) {
  const x = d ? new Date(d) : new Date();
  return Number.isNaN(x.getTime()) ? '' : x.toISOString().slice(0, 10);
}

function lienFiche(p) {
  try { return p ? buildProductPublicPath(p) : ''; } catch (e) { return ''; }
}

async function getListe(req, res, next) {
  try {
    const filtreProduit = mongoose.Types.ObjectId.isValid(String(req.query.produit || '')) ? String(req.query.produit) : '';
    let avis = [];
    let produitFiltre = null;
    let stats = { total: 0, publies: 0, moyenne: null, produits: 0 };
    if (dbOk()) {
      const match = filtreProduit ? { productId: new mongoose.Types.ObjectId(filtreProduit) } : {};
      const [liste, agg] = await Promise.all([
        ProductReview.find(match).sort({ date: -1, _id: -1 }).limit(300).lean(),
        ProductReview.aggregate([
          { $match: match },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              publies: { $sum: { $cond: ['$publie', 1, 0] } },
              moyenne: { $avg: { $cond: ['$publie', '$note', null] } },
              produits: { $addToSet: { $cond: ['$publie', '$productId', null] } },
            },
          },
        ]),
      ]);
      const ids = [...new Set(liste.map((a) => String(a.productId)))];
      const produits = ids.length
        ? await Product.find({ _id: { $in: ids } }).select('_id name sku slug imageUrl').lean()
        : [];
      const parId = new Map(produits.map((p) => [String(p._id), p]));
      avis = liste.map((a) => {
        const p = parId.get(String(a.productId)) || null;
        return { ...a, produit: p, lienFiche: lienFiche(p) };
      });
      if (agg[0]) {
        stats = {
          total: agg[0].total,
          publies: agg[0].publies,
          moyenne: agg[0].moyenne == null ? null : Math.round(agg[0].moyenne * 10) / 10,
          produits: (agg[0].produits || []).filter(Boolean).length,
        };
      }
      if (filtreProduit) {
        produitFiltre = parId.get(filtreProduit)
          || await Product.findById(filtreProduit).select('_id name sku slug').lean();
      }
    }
    return res.render('admin/avis-produits', {
      title: 'Avis produits',
      activeKey: 'avis-produits',
      avis,
      stats,
      produitFiltre,
      dbConnected: dbOk(),
      successMessage: req.query.ok ? String(req.query.ok).slice(0, 120) : null,
    });
  } catch (err) {
    return next(err);
  }
}

function rendreFormulaire(res, { review, valeurs, produit, erreur, status = 200 }) {
  return res.status(status).render('admin/avis-produit-form', {
    title: review ? "Modifier l'avis" : 'Ajouter un avis',
    activeKey: 'avis-produits',
    review: review || null,
    valeurs,
    produit: produit || null,
    errorMessage: erreur || null,
  });
}

async function getNouveau(req, res, next) {
  try {
    let produit = null;
    const pid = String(req.query.produit || '');
    if (dbOk() && mongoose.Types.ObjectId.isValid(pid)) {
      produit = await Product.findById(pid).select('_id name sku').lean();
    }
    return rendreFormulaire(res, {
      valeurs: { productId: produit ? String(produit._id) : '', note: 5, date: dateInput(), publie: true },
      produit,
    });
  } catch (err) {
    return next(err);
  }
}

async function chargerProduit(id) {
  return mongoose.Types.ObjectId.isValid(String(id || ''))
    ? Product.findById(id).select('_id name sku').lean()
    : null;
}

async function postCreer(req, res, next) {
  try {
    if (!dbOk()) return rendreFormulaire(res, { valeurs: req.body || {}, erreur: 'Base de données indisponible.', status: 503 });
    const r = await productReviews.validerSaisie(req.body);
    if (!r.ok) {
      return rendreFormulaire(res, { valeurs: r.valeurs, produit: await chargerProduit(r.valeurs.productId), erreur: r.erreur, status: 400 });
    }
    await ProductReview.create({ ...r.doc, creePar: adminName(req) });
    const suite = req.body && req.body.suite === 'autre'
      ? `/admin/avis-produits/nouveau?produit=${r.produit._id}`
      : `/admin/avis-produits?produit=${r.produit._id}`;
    return res.redirect(`${suite}${suite.includes('?') ? '&' : '?'}ok=${encodeURIComponent('Avis ajouté ✓')}`);
  } catch (err) {
    return next(err);
  }
}

async function chargerAvis(id) {
  if (!dbOk() || !mongoose.Types.ObjectId.isValid(String(id || ''))) return null;
  return ProductReview.findById(id).lean();
}

async function getModifier(req, res, next) {
  try {
    const review = await chargerAvis(req.params.id);
    if (!review) return res.status(404).redirect('/admin/avis-produits');
    return rendreFormulaire(res, {
      review,
      valeurs: { ...review, productId: String(review.productId), date: dateInput(review.date) },
      produit: await chargerProduit(review.productId),
    });
  } catch (err) {
    return next(err);
  }
}

async function postModifier(req, res, next) {
  try {
    const review = await chargerAvis(req.params.id);
    if (!review) return res.status(404).redirect('/admin/avis-produits');
    const r = await productReviews.validerSaisie(req.body);
    if (!r.ok) {
      return rendreFormulaire(res, { review, valeurs: r.valeurs, produit: await chargerProduit(r.valeurs.productId), erreur: r.erreur, status: 400 });
    }
    await ProductReview.updateOne({ _id: review._id }, { $set: { ...r.doc, updatedAt: new Date() } });
    return res.redirect(`/admin/avis-produits?produit=${r.produit._id}&ok=${encodeURIComponent('Avis enregistré ✓')}`);
  } catch (err) {
    return next(err);
  }
}

function retour(req, review, message) {
  const depuis = String((req.body && req.body.retour) || '');
  const base = depuis === 'produit' ? `/admin/avis-produits?produit=${review.productId}` : '/admin/avis-produits';
  return `${base}${base.includes('?') ? '&' : '?'}ok=${encodeURIComponent(message)}`;
}

async function postPublication(req, res, next) {
  try {
    const review = await chargerAvis(req.params.id);
    if (!review) return res.status(404).redirect('/admin/avis-produits');
    const publie = !review.publie;
    await ProductReview.updateOne({ _id: review._id }, { $set: { publie, updatedAt: new Date() } });
    return res.redirect(retour(req, review, publie ? 'Avis affiché sur la fiche ✓' : 'Avis masqué ✓'));
  } catch (err) {
    return next(err);
  }
}

async function postSupprimer(req, res, next) {
  try {
    const review = await chargerAvis(req.params.id);
    if (!review) return res.status(404).redirect('/admin/avis-produits');
    await ProductReview.deleteOne({ _id: review._id });
    return res.redirect(retour(req, review, 'Avis supprimé ✓'));
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getListe,
  getNouveau,
  postCreer,
  getModifier,
  postModifier,
  postPublication,
  postSupprimer,
};
