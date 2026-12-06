'use strict';

const mongoose = require('mongoose');

/**
 * Avis client sur UNE fiche produit, saisi à la main dans le back-office
 * (/admin/avis-produits) à partir d'un retour reçu par e-mail, téléphone,
 * WhatsApp ou l'enquête après livraison.
 *
 * Ces avis s'affichent sur la fiche et alimentent le balisage
 * `AggregateRating` + `Review` du JSON-LD : ce sont eux qui font apparaître
 * les étoiles dans les résultats Google. D'où trois règles :
 *  - un avis = un vrai retour client. Jamais d'avis inventé, jamais d'avis
 *    recopié depuis Google ou un autre site (Google interdit de reprendre en
 *    étoiles des avis venus d'ailleurs) ;
 *  - `date` est la date du retour du client, affichée sur la fiche (obligation
 *    d'affichage de la date, art. D111-17 du Code de la consommation) ;
 *  - `achatVerifie` n'est posé que si la commande saisie existe et contient
 *    ce produit : c'est ce qui autorise la mention « Achat vérifié ».
 */
const productReviewSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },

    /* Nom tel qu'affiché : prénom + initiale (« Julien F. ») suffit et
       protège le client. */
    auteur: { type: String, required: true, trim: true, maxlength: 60 },
    ville: { type: String, default: '', trim: true, maxlength: 60 },
    /* Véhicule du client (« Golf 7 1.4 TSI ») : ce qui rassure le plus un
       acheteur de pièce, avant même la note. */
    vehicule: { type: String, default: '', trim: true, maxlength: 80 },

    note: { type: Number, required: true, min: 1, max: 5 },
    titre: { type: String, default: '', trim: true, maxlength: 120 },
    texte: { type: String, required: true, trim: true, maxlength: 3000 },
    date: { type: Date, required: true, default: Date.now },

    commandeNumero: { type: String, default: '', trim: true, maxlength: 40 },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    achatVerifie: { type: Boolean, default: false },

    /* Décoché : l'avis reste en base mais ne s'affiche plus et ne compte plus
       dans la note. */
    publie: { type: Boolean, default: true, index: true },

    creePar: { type: String, default: '', trim: true },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'productreviews' }
);

productReviewSchema.index({ productId: 1, publie: 1, date: -1 });

module.exports = mongoose.models.ProductReview
  || mongoose.model('ProductReview', productReviewSchema);
