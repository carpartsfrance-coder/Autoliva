'use strict';

/**
 * Vente vers la Grande-Bretagne (Angleterre, Écosse, pays de Galles) :
 * c'est une EXPORTATION, pas une vente intra-UE.
 *
 *  - TVA française : exonérée (art. 262 I du CGI). Le prix payé est donc HT
 *    pour les lignes en régime normal et pour le port. Les lignes vendues sous
 *    le régime de la marge gardent leur prix (rien à retirer : aucune TVA n'y
 *    est affichée), l'export étant de toute façon exonéré.
 *  - TVA britannique (20 %) et droits de douane : payés par le client au
 *    transporteur à la livraison (incoterm DAP), avec ses frais de dossier.
 *  - Envois de £135 ou moins : depuis 2021 la TVA britannique doit être
 *    facturée par le VENDEUR, qui doit alors être immatriculé à la TVA au
 *    Royaume-Uni. Autoliva ne l'est pas : ces commandes sont refusées.
 *  - Consigne encaissée à la commande : hors TVA (caution), elle s'ajoute
 *    telle quelle au total HT et se rembourse au retour de l'ancienne pièce.
 *  - Irlande du Nord (codes postaux « BT ») : reste dans l'espace TVA de l'UE
 *    pour les marchandises (cadre de Windsor). Pas d'export : TVA française
 *    normale, comme une vente vers l'UE.
 *
 * Tout est inerte tant que EXPORT_UK_ACTIF n'est pas à 1 : le site se comporte
 * alors exactement comme avant (TTC, zone Europe). À faire valider par le
 * cabinet comptable avant de l'allumer.
 */

const { normalizeCountryCode } = require('../config/shippingZones');
const reverseCharge = require('./reverseCharge');

const LEGAL_MENTION = 'Exonération de TVA — exportation hors de l\'Union européenne, art. 262 I du CGI '
  + '(art. 146 directive 2006/112/CE). TVA à l\'importation et droits de douane britanniques à la charge du destinataire (DAP).';

/* £135 ≈ 160 € : on garde une marge pour les variations de change. Réglable. */
const SEUIL_DEFAUT_EUR = 165;

function exportActif() {
  return String(process.env.EXPORT_UK_ACTIF || '').trim() === '1';
}

/** Valeur (centimes, HT) jusqu'à laquelle une commande vers la Grande-Bretagne est refusée. */
function seuilCents() {
  const brut = Number(String(process.env.UK_SEUIL_TVA_EUR || '').replace(',', '.'));
  const eur = Number.isFinite(brut) && brut > 0 ? brut : SEUIL_DEFAUT_EUR;
  return Math.round(eur * 100);
}

/** Irlande du Nord : codes postaux commençant par BT. */
function estIrlandeDuNord(postalCode) {
  return /^BT/i.test(String(postalCode == null ? '' : postalCode).replace(/\s+/g, ''));
}

/** true si l'adresse de LIVRAISON est en Grande-Bretagne (Royaume-Uni hors Irlande du Nord). */
function estGrandeBretagne(country, postalCode) {
  return normalizeCountryCode(country) === 'GB' && !estIrlandeDuNord(postalCode);
}

/**
 * Décide du régime d'une commande vers le Royaume-Uni.
 *
 * @param {object} p
 * @param {object} p.adresse adresse de livraison { country, postalCode }
 * @param {Array} p.lignes lignes APRÈS remise { unitPriceCents, quantity, lineTotalCents, vatRecoverable }
 * @param {number} p.portCents frais de port TTC
 * @param {number} [p.consigneCents] consigne encaissée à la commande
 * @returns {{ export: false } | { export: true, bloque: string|null, calcul: object, totalCents: number }}
 *   bloque : 'seuil' (≤ £135), sinon null. totalCents = HT + consigne encaissée
 *   = le montant à débiter.
 */
function regimeRoyaumeUni({ adresse, lignes, portCents, consigneCents = 0 } = {}) {
  if (!exportActif()) return { export: false };
  const a = adresse || {};
  if (!estGrandeBretagne(a.country, a.postalCode)) return { export: false };

  const calcul = reverseCharge.applyReverseCharge(lignes || [], portCents);
  const consigne = Math.max(0, Math.round(Number(consigneCents) || 0));
  const totalCents = calcul.newTotalCents + consigne;
  if (calcul.itemsTotalHtCents <= seuilCents()) return { export: true, bloque: 'seuil', calcul, totalCents };
  return { export: true, bloque: null, calcul, totalCents };
}

/** Champ `Order.vat` d'une commande exportée. */
function vatCommande(calcul, pays) {
  return {
    reverseCharge: false,
    export: true,
    vatNumber: '',
    vatNumberValidated: false,
    vatCountry: pays || 'GB',
    htCents: calcul.htBaseCents,
    vatAmountCents: calcul.vatAmountCents,
    rate: 0,
    legalMention: LEGAL_MENTION,
  };
}

/** Vente HT (autoliquidation UE OU export) : vrai si aucune TVA française n'est facturée. */
function venteHorsTaxe(order) {
  const v = order && order.vat;
  return !!(v && (v.reverseCharge || v.export));
}

module.exports = {
  LEGAL_MENTION,
  SEUIL_DEFAUT_EUR,
  exportActif,
  seuilCents,
  estIrlandeDuNord,
  estGrandeBretagne,
  regimeRoyaumeUni,
  vatCommande,
  venteHorsTaxe,
};
