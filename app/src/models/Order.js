const mongoose = require('mongoose');

const orderItemSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    name: { type: String, required: true, trim: true },
    sku: { type: String, default: '', trim: true },
    optionsSelection: { type: Object, default: {} },
    optionsSummary: { type: String, default: '', trim: true },
    unitPriceCents: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1, max: 99 },
    lineTotalCents: { type: Number, required: true, min: 0 },
    itemType: {
      type: String,
      enum: ['standard', 'exchange', 'exchange_cloning', 'standalone_cloning', ''],
      default: '',
    },
    // Snapshot du régime TVA du produit AU MOMENT de la commande : seules les
    // lignes vatRecoverable=true sont éligibles à l'autoliquidation (HT). Figé
    // ici pour qu'un changement ultérieur du produit ne réécrive pas la facture.
    vatRecoverable: { type: Boolean, default: false },
  },
  { _id: false }
);

const shipmentDocumentSchema = new mongoose.Schema(
  {
    originalName: { type: String, default: '', trim: true },
    storedName: { type: String, default: '', trim: true },
    storedPath: { type: String, default: '', trim: true },
    mimeType: { type: String, default: 'application/pdf', trim: true },
    sizeBytes: { type: Number, default: 0 },
    stamped: { type: Boolean, default: false },
    fileData: { type: Buffer, default: null, select: false },
    uploadedAt: { type: Date, default: null },
  },
  { _id: false }
);

const shipmentSchema = new mongoose.Schema(
  {
    label: { type: String, default: '', trim: true },
    carrier: { type: String, default: '', trim: true },
    trackingNumber: { type: String, required: true, trim: true },
    note: { type: String, default: '', trim: true },
    document: { type: shipmentDocumentSchema, default: null },
    jumingoShipmentId: { type: String, default: '', trim: true }, // si étiquette créée via l'API Jumingo
    createdAt: { type: Date, required: true },
    createdBy: { type: String, default: '', trim: true },
  },
  { timestamps: false }
);

/* ──────────────────────────────────────────────────────────────────────
 * Remboursements et avoirs (credit notes)
 * - `refunds[]` : trace chaque remboursement (auto via Mollie, ou manuel)
 * - `creditNotes[]` : trace les avoirs PDF générés, avec leur propre
 *   numérotation (AV-YYYY-NNNN). Un avoir peut être lié à un refund.
 * ───────────────────────────────────────────────────────────────────── */
const refundLineSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, default: null },
    name: { type: String, default: '', trim: true },
    sku: { type: String, default: '', trim: true },
    quantity: { type: Number, default: 1, min: 0 },
    unitPriceCents: { type: Number, default: 0, min: 0 },
    lineTotalCents: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const refundSchema = new mongoose.Schema(
  {
    amountCents: { type: Number, required: true, min: 1 },
    reason: { type: String, default: '', trim: true },
    /* Nature du remboursement : 'standard' (remboursement commercial, donne
     * lieu à un avoir TVA) vs 'consigne' (retour de caution hors-TVA, pas
     * d'avoir, ne change pas le statut commercial de la commande). */
    kind: { type: String, enum: ['standard', 'consigne'], default: 'standard' },
    method: {
      type: String,
      enum: ['mollie', 'scalapay', 'manual', 'bank_transfer', 'cash', 'other'],
      default: 'manual',
    },
    /* Identifiant côté provider (mollie refund id, scalapay refund id) */
    providerRefundId: { type: String, default: '', trim: true, index: true },
    providerStatus: { type: String, default: '', trim: true },
    providerRawResponse: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
    /* Numéro d'avoir lié, si un PDF a été généré */
    creditNoteNumber: { type: String, default: '', trim: true },
    /* Lignes remboursées (optionnel, sert au PDF d'avoir) */
    lines: { type: [refundLineSchema], default: [] },
    /* Métadonnées */
    createdAt: { type: Date, required: true },
    createdBy: { type: String, default: '', trim: true },
    notes: { type: String, default: '', trim: true },
  },
  { timestamps: false }
);

const creditNoteSchema = new mongoose.Schema(
  {
    number: { type: String, required: true, trim: true, index: true },
    issuedAt: { type: Date, required: true },
    totalCents: { type: Number, required: true, min: 0 },
    reason: { type: String, default: '', trim: true },
    /* Lignes de l'avoir (peut différer du refund si avoir sans remboursement) */
    lines: { type: [refundLineSchema], default: [] },
    /* PDF binaire stocké en base (Render = filesystem éphémère) */
    pdfData: { type: Buffer, default: null, select: false },
    pdfSizeBytes: { type: Number, default: 0 },
    /* Lien optionnel vers le refund correspondant (index dans refunds[]).
       null = avoir émis SANS remboursement par le site (remboursé autrement :
       virement, geste commercial…). */
    refundIndex: { type: Number, default: null },
    createdBy: { type: String, default: '', trim: true },
    /* Notes internes — typiquement comment le client a réellement été remboursé. */
    notes: { type: String, default: '', trim: true },
  },
  { timestamps: false }
);

const consigneLineSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    name: { type: String, required: true, trim: true },
    sku: { type: String, default: '', trim: true },
    quantity: { type: Number, required: true, min: 1, max: 99 },
    amountCents: { type: Number, required: true, min: 0 },
    delayDays: { type: Number, required: true, min: 0, max: 3650 },
    startAt: { type: Date, default: null },
    dueAt: { type: Date, default: null, index: true },
    receivedAt: { type: Date, default: null },
    /* Consigne ENCAISSÉE à la commande (caution hors-TVA) — vs simple suivi. */
    charged: { type: Boolean, default: false },
    chargedCents: { type: Number, default: 0, min: 0 },
    refundedAt: { type: Date, default: null },
    refundedCents: { type: Number, default: 0, min: 0 },
  },
  { timestamps: false }
);

const addressSnapshotSchema = new mongoose.Schema(
  {
    label: { type: String, default: '', trim: true },
    fullName: { type: String, default: '', trim: true },
    phone: { type: String, default: '', trim: true },
    line1: { type: String, required: true, trim: true },
    line2: { type: String, default: '', trim: true },
    postalCode: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    country: { type: String, default: 'France', trim: true },
  },
  { _id: false }
);

const statusHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ['draft', 'pending_payment', 'paid', 'processing', 'label_created', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'partially_refunded'],
      required: true,
    },
    cloningStatus: { type: String, default: null, trim: true },
    returnStatus: { type: String, default: null, trim: true },
    changedAt: { type: Date, required: true },
    changedBy: { type: String, default: '', trim: true },
    note: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const emailSentSchema = new mongoose.Schema(
  {
    type: { type: String, required: true, trim: true },
    sentAt: { type: Date, required: true },
    recipientEmail: { type: String, default: '', trim: true },
    status: { type: String, enum: ['sent', 'failed'], default: 'sent' },
    reason: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const smsSentSchema = new mongoose.Schema(
  {
    type: { type: String, required: true, trim: true },
    sentAt: { type: Date, required: true },
    recipientPhone: { type: String, default: '', trim: true },
    status: { type: String, enum: ['sent', 'failed'], default: 'sent' },
    reason: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const attributionTouchSubSchema = new mongoose.Schema(
  {
    gclid: { type: String, default: '', trim: true },
    gbraid: { type: String, default: '', trim: true },
    wbraid: { type: String, default: '', trim: true },
    fbclid: { type: String, default: '', trim: true },
    msclkid: { type: String, default: '', trim: true },
    utmSource: { type: String, default: '', trim: true },
    utmMedium: { type: String, default: '', trim: true },
    utmCampaign: { type: String, default: '', trim: true },
    utmContent: { type: String, default: '', trim: true },
    utmTerm: { type: String, default: '', trim: true },
    landingPath: { type: String, default: '', trim: true },
    referrer: { type: String, default: '', trim: true },
    capturedAt: { type: Date, default: null },
  },
  { _id: false }
);

const orderDocumentSchema = new mongoose.Schema(
  {
    docType: {
      type: String,
      enum: ['etiquette_envoi', 'bon_retour', 'recuperation_clonage', 'facture', 'bon_commande', 'autre'],
      default: 'autre',
    },
    originalName: { type: String, default: '', trim: true },
    storedName: { type: String, default: '', trim: true },
    storedPath: { type: String, default: '', trim: true },
    mimeType: { type: String, default: 'application/pdf', trim: true },
    sizeBytes: { type: Number, default: 0 },
    stamped: { type: Boolean, default: false },
    fileData: { type: Buffer, default: null, select: false },
    note: { type: String, default: '', trim: true },
    uploadedAt: { type: Date, default: null },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminUser', default: null },
    uploadedByName: { type: String, default: '', trim: true },
  },
  { timestamps: false }
);

const orderSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    number: { type: String, required: true, unique: true, trim: true },
    invoice: {
      number: { type: String, default: '', trim: true, index: true },
      issuedAt: { type: Date, default: null },
    },
    status: {
      type: String,
      enum: ['draft', 'pending_payment', 'paid', 'processing', 'label_created', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'partially_refunded'],
      default: 'pending_payment',
      required: true,
    },
    orderType: {
      type: String,
      enum: ['standard', 'exchange', 'exchange_cloning', 'standalone_cloning'],
      default: 'standard',
    },
    cloningStatus: {
      type: String,
      enum: [
        'pending_label',
        'label_sent',
        'client_piece_in_transit',
        'client_piece_received',
        'cloning_in_progress',
        'cloning_done',
        'cloning_failed',
        null,
      ],
      default: null,
    },
    returnStatus: {
      type: String,
      enum: [
        'not_applicable',
        'pending',
        'label_sent',
        'in_transit',
        'received',
        'inspected_ok',
        'inspected_nok',
        'overdue',
      ],
      default: 'not_applicable',
    },
    cloningDates: {
      labelSentAt: { type: Date, default: null },
      clientPieceReceivedAt: { type: Date, default: null },
      cloningStartedAt: { type: Date, default: null },
      cloningCompletedAt: { type: Date, default: null },
      shippedToClientAt: { type: Date, default: null },
    },
    cloningTracking: {
      carrier: { type: String, default: '', trim: true },
      trackingNumber: { type: String, default: '', trim: true },
      trackingUrl: { type: String, default: '', trim: true },
    },
    cloningFailureNote: { type: String, default: '', trim: true },
    returnDates: {
      returnDueDate: { type: Date, default: null },
      returnLabelSentAt: { type: Date, default: null },
      returnReceivedAt: { type: Date, default: null },
      returnInspectedAt: { type: Date, default: null },
    },
    /* Approvisionnement de la pièce — saisi MANUELLEMENT par le commercial,
     * INDÉPENDANT du stock du site (qui n'est pas fiable pour le sourcing).
     * Permet de savoir, par commande, s'il faut commander la pièce au fournisseur.
     *   a_verifier  → nouvelle commande, pas encore triée (défaut)
     *   a_commander → à sourcer chez un fournisseur
     *   commandee   → commandée au fournisseur, en attente de réception
     *   en_stock    → en stock / reçue à l'atelier, prête à préparer
     * orderedAt + expectedDays : suivi de la commande fournisseur → alerte si la
     * pièce n'est pas reçue dans le délai (commandee + orderedAt+expectedDays < now). */
    sourcing: {
      status: {
        type: String,
        enum: ['a_verifier', 'a_commander', 'commandee', 'en_stock'],
        default: 'a_verifier',
      },
      orderedAt: { type: Date, default: null },
      expectedDays: { type: Number, default: null, min: 0, max: 3650 },
      note: { type: String, default: '', trim: true },
      updatedAt: { type: Date, default: null },
      updatedBy: { type: String, default: '', trim: true },
    },
    /* Date de livraison ANNONCÉE AU CLIENT, saisie dans le panneau de la liste
     * des commandes. Distincte de sourcing.expectedDays (réception fournisseur,
     * interne). Chaque nouvelle date part au client par e-mail — voir
     * notifications.deliveryEstimateSentFor. */
    deliveryEstimate: {
      date: { type: Date, default: null },
      updatedAt: { type: Date, default: null },
      updatedBy: { type: String, default: '', trim: true },
    },
    statusHistory: { type: [statusHistorySchema], default: [] },
    // ── Archivage & corbeille (soft delete) ─────────────────────────────
    archived: { type: Boolean, default: false },
    archivedAt: { type: Date, default: null },
    archivedBy: { type: String, default: '', trim: true },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: String, default: '', trim: true },
    deleteReason: { type: String, default: '', trim: true },
    accountType: { type: String, enum: ['particulier', 'pro'], required: true },
    /* Langue du client, mémorisée à la création. Les e-mails partent bien
       après la commande, souvent depuis un cron : la session n'existe plus,
       et sans ce champ un acheteur allemand recevait tout en français. */
    lang: { type: String, enum: ['fr', 'de', 'en'], default: 'fr' },

    paymentProvider: { type: String, default: 'mollie', trim: true },
    paymentStatus: { type: String, default: 'pending', trim: true },
    molliePaymentId: { type: String, default: '', trim: true, index: true },
    molliePaymentStatus: { type: String, default: '', trim: true },
    mollieCheckoutUrl: { type: String, default: '', trim: true },
    mollieProfileId: { type: String, default: '', trim: true },
    molliePaidAt: { type: Date, default: null },
    mollieLastCheckedAt: { type: Date, default: null },
    /* Frais Mollie en centimes (= amount - settlementAmount). Capturé via
     * webhook quand la transaction est settled. Sert au calcul du bénéfice
     * net dans /admin/finance. Null tant que Mollie n'a pas settle la
     * transaction (typiquement < 24h après le paiement). */
    molliePaymentFeeCents: { type: Number, default: null, min: 0 },
    scalapayOrderToken: { type: String, default: '', trim: true, index: true },
    scalapayCheckoutUrl: { type: String, default: '', trim: true },
    scalapayStatus: { type: String, default: '', trim: true },
    scalapayCapturedAt: { type: Date, default: null },
    scalapayLastCheckedAt: { type: Date, default: null },
    stockReservedAt: { type: Date, default: null },
    stockReleasedAt: { type: Date, default: null },
    currency: { type: String, default: 'EUR', trim: true },
    shippingMethod: { type: String, default: 'domicile', trim: true },
    shippingCostCents: { type: Number, default: 0, min: 0 },
    itemsSubtotalCents: { type: Number, default: 0, min: 0 },
    clientDiscountPercent: { type: Number, default: 0, min: 0, max: 100 },
    clientDiscountCents: { type: Number, default: 0, min: 0 },
    promoCode: { type: String, default: '', trim: true },
    promoDiscountCents: { type: Number, default: 0, min: 0 },
    itemsTotalAfterDiscountCents: { type: Number, default: 0, min: 0 },
    notifications: {
      orderConfirmationSentAt: { type: Date, default: null },
      consigneStartSentAt: { type: Date, default: null },
      consigneReceivedSentAt: { type: Date, default: null },
      consigneReminderSoonSentAt: { type: Date, default: null },
      consigneOverdueSentAt: { type: Date, default: null },
      shipmentLastSentAt: { type: Date, default: null },
      shipmentTrackingNumbersSent: { type: [String], default: [] },
      deliveryConfirmedSentAt: { type: Date, default: null },
      statusChangeSentAt: { type: Date, default: null },
      /* Dernière date de livraison ENVOYÉE au client (AAAA-MM-JJ) : la même
         date enregistrée deux fois ne réécrit pas au client. */
      deliveryEstimateSentFor: { type: String, default: '', trim: true },
      deliveryEstimateSentAt: { type: Date, default: null },
      /* HISTORIQUE. Skeepers / Avis Vérifiés a été retiré en octobre 2026 :
         plus rien n'écrit ce champ, il est conservé pour que les demandes
         poussées avant cette date restent lisibles. */
      skeepersReviewRequestedAt: { type: Date, default: null },
      /* Demande d'avis GOOGLE (e-mail / SMS / WhatsApp), envoyée par nous
         depuis le détail de la commande. `...At` = dernière demande, tous
         canaux confondus ; `...Channels` = canaux déjà utilisés, pour que
         l'admin voie d'un coup d'œil ce qui est déjà parti. */
      googleReviewRequestedAt: { type: Date, default: null },
      googleReviewChannels: { type: [String], default: [] },
    },
    emailsSent: { type: [emailSentSchema], default: [] },
    smsSent: { type: [smsSentSchema], default: [] },
    consigne: {
      lines: { type: [consigneLineSchema], default: [] },
      /* Somme des consignes ENCAISSÉES à la commande (caution hors-TVA).
       * Incluse dans totalCents mais EXCLUE de la base TVA sur la facture. */
      chargedTotalCents: { type: Number, default: 0, min: 0 },
      /* Remboursement de la caution au retour du core (validation manuelle). */
      refundedTotalCents: { type: Number, default: 0, min: 0 },
      refundedAt: { type: Date, default: null },
      refundMethod: { type: String, default: '', trim: true },
      refundProviderRefundId: { type: String, default: '', trim: true },
      /* Verrou anti-double-remboursement : posé avant l'appel Mollie,
       * relâché en cas d'échec, périmé automatiquement après 2 min. */
      refundInProgressAt: { type: Date, default: null },
    },
    shipments: { type: [shipmentSchema], default: [] },
    /* Étiquette Jumingo achetée mais en attente de paiement externe (PayPal/CB).
     * Renseignée à l'achat, vidée une fois le PDF + suivi récupérés. */
    pendingJumingoLabel: {
      orderNumber: { type: String, default: '', trim: true },
      shipmentId: { type: String, default: '', trim: true },
      direction: { type: String, default: 'envoi', trim: true },
      carrier: { type: String, default: '', trim: true },
      createdAt: { type: Date, default: null },
    },
    /* Préparation/expédition du jour : état posé manuellement par l'admin pendant
     * son check physique à l'atelier (cockpit /admin/preparation).
     *  - todo    : à préparer (défaut)
     *  - ready   : pièce trouvée, prête à étiqueter/expédier
     *  - blocked : rupture / pièce manquante, ne peut pas partir */
    preparation: {
      state: { type: String, enum: ['todo', 'ready', 'blocked'], default: 'todo' },
      note: { type: String, default: '', trim: true },
      updatedAt: { type: Date, default: null },
      updatedBy: { type: String, default: '', trim: true },
    },
    refunds: { type: [refundSchema], default: [] },
    /* Verrou anti-double-remboursement / double avoir sur la COMMANDE (même idée que
     * consigne.refundInProgressAt) : posé avant l'appel Mollie/Scalapay, relâché à la
     * fin, périmé après 2 min. Sans valeur par défaut : absent = libre. */
    refundLockAt: { type: Date },
    /* Verrou anti-double achat d'étiquette Jumingo (deux clics / deux onglets). */
    jumingoAchatEnCoursAt: { type: Date },
    creditNotes: { type: [creditNoteSchema], default: [] },
    totalCents: { type: Number, required: true, min: 0 },
    // Autoliquidation TVA (reverse charge B2B UE). Rempli seulement si applicable ;
    // sinon reverseCharge=false → vente TTC normale. htCents/vatAmountCents tracent
    // la base HT et la TVA « autoliquidée » (0 € encaissé) pour la facture.
    // NB : totalCents reste le MONTANT ENCAISSÉ (= HT en cas d'autoliquidation).
    vat: {
      reverseCharge: { type: Boolean, default: false },
      /* Exportation vers la Grande-Bretagne (art. 262 I CGI) : vente HT, TVA et
         droits britanniques payés par le client à la livraison. Voir
         services/exportRoyaumeUni.js. Exclusif de reverseCharge. */
      export: { type: Boolean, default: false },
      vatNumber: { type: String, default: '', trim: true },
      vatNumberValidated: { type: Boolean, default: false },
      vatCountry: { type: String, default: '', trim: true },   // code ISO du pays UE
      htCents: { type: Number, default: 0, min: 0 },           // base HT des lignes autoliquidées
      vatAmountCents: { type: Number, default: 0, min: 0 },    // TVA autoliquidée (non encaissée)
      rate: { type: Number, default: 0 },                       // 0 si autoliquidation
      viesCheckedAt: { type: Date, default: null },
      legalMention: { type: String, default: '', trim: true },
    },
    /**
     * Régime de TVA de CETTE vente — décidé au cas par cas, après l'achat.
     *
     * ── POURQUOI SUR LA COMMANDE, ET PAS SUR LE PRODUIT ────────────────────
     *
     * L'article 297 A du CGI ne subordonne pas la marge au bien, mais au STATUT
     * DU VENDEUR de la pièce. Or un même fournisseur facture tantôt sous marge,
     * tantôt en autoliquidation intracommunautaire : le régime est donc une
     * propriété de la FACTURE D'ACHAT, jamais de la fiche catalogue.
     *
     * Et la pièce est sourcée APRÈS la vente : au paiement, on ignore encore
     * chez qui on achètera. Le régime ne peut donc se décider qu'ici, une fois
     * la facture fournisseur en main — d'où le défaut `normal`.
     *
     * ⚠ NE PAS CONFONDRE avec `Product.vatRecoverable`, qui ne pilote que
     * l'affichage du prix HT sur la fiche et l'éligibilité à l'autoliquidation.
     * Ce champ-ci est le SEUL qui détermine la TVA facturée.
     *
     * `normal` est toujours défendable : l'article 297 C autorise expressément
     * à renoncer à la marge, opération par opération et sans formalisme. Ne
     * rien décider ne coûte qu'une économie manquée, jamais une irrégularité.
     */
    vatScheme: { type: String, enum: ['normal', 'margin'], default: 'normal', index: true },

    /**
     * L'achat correspondant, saisi au moment du règlement fournisseur.
     *
     * `priceCents` n'est pas un confort comptable : la marge se calcule sur
     * (prix de vente − prix d'achat). Sans lui, le régime de la marge est
     * mathématiquement inapplicable — d'où son caractère obligatoire dès que
     * `vatScheme` vaut `margin`.
     */
    purchase: {
      supplier: { type: String, default: '', trim: true },
      priceCents: { type: Number, default: null, min: 0 },
      invoiceRef: { type: String, default: '', trim: true },
      /** Ce que porte la facture du fournisseur, tel quel. */
      supplierRegime: {
        type: String,
        enum: ['', 'tva_deductible', 'marge', 'intracom_autoliquidation', 'non_assujetti'],
        default: '',
      },
      decidedAt: { type: Date, default: null },
      decidedByName: { type: String, default: '', trim: true },

      /* ── La facture du fournisseur, en pièce jointe ────────────────────────
       *
       * ⚠ VOLONTAIREMENT HORS DE `documents[]`.
       *
       * `GET /compte/commandes/:orderId/documents/:docId` sert au client
       * n'importe quelle entrée de `documents[]` de SA commande, sans regarder
       * le type. Une facture d'achat y révélerait le prix payé au fournisseur,
       * donc la marge, à l'acheteur lui-même.
       *
       * Rangée ici, aucune route client ne peut la lire : la fuite n'est pas
       * évitée par un filtre qu'on pourrait oublier, elle est impossible.
       *
       * C'est aussi la pièce qui JUSTIFIE la marge en cas de contrôle : sans
       * facture d'achat, l'administration ne peut pas vérifier la base (PV − PA)
       * et reconstitue la TVA sur le prix de vente entier.
       */
      invoiceFile: {
        originalName: { type: String, default: '', trim: true },
        mimeType: { type: String, default: 'application/pdf', trim: true },
        sizeBytes: { type: Number, default: 0 },
        /* select:false — un `Order.find()` de liste ne doit jamais charger
           plusieurs mégaoctets de PDF sans l'avoir demandé. */
        data: { type: Buffer, default: null, select: false },
        uploadedAt: { type: Date, default: null },
        uploadedByName: { type: String, default: '', trim: true },
      },
    },

    items: { type: [orderItemSchema], required: true },
    shippingAddress: { type: addressSnapshotSchema, required: true },
    billingAddress: { type: addressSnapshotSchema, required: true },
    vehicle: {
      identifierType: { type: String, enum: ['', 'plate', 'vin'], default: '', trim: true },
      plate: { type: String, default: '', trim: true },
      vin: { type: String, default: '', trim: true },
      consentAt: { type: Date, default: null },
      providedAt: { type: Date, default: null },
    },
    legal: {
      cgvAcceptedAt: { type: Date, default: null },
      cgvSlug: { type: String, default: 'cgv', trim: true },
      cgvUpdatedAt: { type: Date, default: null },
    },
    source: {
      channel: {
        type: String,
        enum: ['website', 'phone', 'email', 'whatsapp', 'leboncoin', 'marketplace', 'salon', 'manual', 'other'],
        default: 'website',
      },
      detail: { type: String, default: '', trim: true },
    },
    isManual: { type: Boolean, default: false },
    // Flag GA4/GTM : passe à true la première fois que la page de confirmation
    // a poussé l'event `purchase` dans le dataLayer. Permet d'éviter les
    // doubles comptages (reload, re-visite, etc.) côté serveur.
    analyticsTracked: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminUser', default: null },
    noteInternal: { type: String, default: '', trim: true },
    noteClient: { type: String, default: '', trim: true },
    quoteReference: { type: String, default: '', trim: true },
    documents: { type: [orderDocumentSchema], default: [] },

    // ── Attribution Google Ads / UTM ─────────────────────────────────────
    // Rempli au moment du Order.create par buildOrderAttribution(req).
    // Utilisé par le job d'upload Offline Conversions Import (PR 3).
    attribution: {
      firstTouch: { type: attributionTouchSubSchema, default: null },
      lastTouch: { type: attributionTouchSubSchema, default: null },
      // Dernière arrivée avant la commande (pub, Google gratuit, ChatGPT, autre
      // site), sans la préférence de 90 jours pour le gclid de lastTouch.
      // Absente = client arrivé directement, ou commande d'avant le 11/2026.
      // Voir captureAttribution.
      visitTouch: { type: attributionTouchSubSchema, default: null },
      ga4ClientId: { type: String, default: '', trim: true },
      ga4SessionId: { type: String, default: '', trim: true },
      uploadedToGoogleAdsAt: { type: Date, default: null, index: true },
      googleAdsConversionId: { type: String, default: '', trim: true },
      uploadError: { type: String, default: '', trim: true },
    },

    /* ── Ce que Google Ads sait de cette vente (googleAdsConversionSync) ──
     *
     * Depuis le 08/11/2026 la valeur envoyée est la MARGE (margeCommande.js),
     * avec le n° de commande comme identifiant de transaction : un nouvel
     * envoi avec le même identifiant corrige la valeur chez Google
     * (remboursement → 0, prix d'achat saisi après coup → marge exacte).
     * Sans ce bloc (ventes envoyées avant), aucune correction n'est possible :
     * un envoi sans identifiant d'origine créerait une 2e conversion. */
    googleAdsConversion: {
      // 'purchase' = achat sur le site après un clic pub ;
      // 'sale'     = vente (téléphone, site…) d'un client venu par une
      //              demande de devis issue d'un clic pub.
      action: { type: String, enum: ['', 'purchase', 'sale'], default: '' },
      transactionId: { type: String, default: '', trim: true },
      conversionAt: { type: Date, default: null },
      uploadedAt: { type: Date, default: null },
      valueCents: { type: Number, default: null },
      estimated: { type: Boolean, default: false },
      clickIds: {
        gclid: { type: String, default: '', trim: true },
        gbraid: { type: String, default: '', trim: true },
        wbraid: { type: String, default: '', trim: true },
      },
      leadId: { type: mongoose.Schema.Types.ObjectId, default: null },
      restatedAt: { type: Date, default: null },
      // Valeur ramenée à 0 (remboursée) : Google n'accepte plus d'ajustement.
      final: { type: Boolean, default: false },
    },

    /* ── Connecteur Comptoir (getcomptoir.fr) ────────────────────────────
     * Trace l'envoi de la commande vers le tableau de bord des ventes.
     * `sentAt` fait office de verrou : posé, la commande n'est plus reprise
     * (leur API ignore de toute façon un externalId déjà connu).
     * `lastError` reste lisible — un échec d'envoi doit pouvoir se constater,
     * pas disparaître dans un catch. */
    comptoir: {
      sentAt: { type: Date, default: null },
      externalId: { type: String, default: '', trim: true },
      duplicate: { type: Boolean, default: false },
      attempts: { type: Number, default: 0, min: 0 },
      lastAttemptAt: { type: Date, default: null },
      lastError: { type: String, default: '', trim: true },
      /* Erreur qui ne passera jamais en réessayant (400 montant, 401 clé) :
         le rattrapage cesse de la reprendre. */
      permanentError: { type: Boolean, default: false },
      /* Dernier statut Comptoir ('preparation' | 'livree' | 'retour') accepté
         par leur API pour cette vente. Vide = jamais confirmé : l'envoi initial
         valait 'preparation'. Sert à ne renvoyer que ce qui a bougé. */
      statusSentFor: { type: String, default: '', trim: true },
      /* Pays (ISO 2 lettres) déjà accepté par Comptoir pour cette vente : leur
         colonne « Pays » n'existe que depuis le 18/09/2026, les ventes plus
         anciennes repartent une fois pour la remplir. */
      countrySentFor: { type: String, default: '', trim: true },
      statusSyncedAt: { type: Date, default: null },
      statusAttempts: { type: Number, default: 0, min: 0 },
      statusError: { type: String, default: '', trim: true },
    },
  },
  {
    timestamps: true,
  }
);

// ---------------------------------------------------------------------------
// Pre-save middleware — validation des sous-statuts et historique automatique
// ---------------------------------------------------------------------------
orderSchema.pre('save', function (next) {
  const order = this;

  // ─── 1. Synchroniser cloningStatus / returnStatus selon orderType ───
  if (order.isModified('orderType')) {
    if (order.orderType === 'exchange_cloning' || order.orderType === 'standalone_cloning') {
      // Clonage : la pièce client est envoyée au DÉBUT, pas de retour séparé
      if (!order.cloningStatus) order.cloningStatus = 'pending_label';
      order.returnStatus = 'not_applicable';
    } else if (order.orderType === 'exchange') {
      // Échange standard : retour attendu J+30 après livraison
      order.cloningStatus = null;
      if (order.returnStatus === 'not_applicable') {
        order.returnStatus = 'pending';
      }
    } else {
      // Standard : rien
      order.cloningStatus = null;
      order.returnStatus = 'not_applicable';
    }
  }

  // ─── 2. Quand la pièce PART (étiquette créée / expédiée / livrée) → calculer
  //         returnDueDate. On déclenche au PREMIER de ces statuts ; le garde
  //         `if (!returnDueDate)` évite de réécrire la date ensuite.
  //         Avant on ne se basait QUE sur 'shipped', or le flux réel passe
  //         label_created → delivered (quasi jamais 'shipped') → la date
  //         n'était jamais posée → le robot de relance ne voyait pas la
  //         commande → aucun rappel envoyé. ───────────────────────────────────
  if (order.isModified('status') && ['label_created', 'shipped', 'delivered'].includes(order.status)) {
    if (!order.returnDates) order.returnDates = {};

    if (order.orderType === 'exchange') {
      // Échange standard : retour J+30 systématique
      if (!order.returnDates.returnDueDate) {
        const dueDate = new Date();
        dueDate.setDate(dueDate.getDate() + 30);
        order.returnDates.returnDueDate = dueDate;
      }
      if (order.returnStatus === 'not_applicable') {
        order.returnStatus = 'pending';
      }
    } else if (order.orderType === 'exchange_cloning') {
      // Clonage : vérifier si un article est de type 'exchange' (commande mixte)
      // Si oui, un retour J+30 est quand même nécessaire pour cet article
      const hasExchangeItem = Array.isArray(order.items)
        && order.items.some(item => item && item.itemType === 'exchange');
      if (hasExchangeItem) {
        if (!order.returnDates.returnDueDate) {
          const dueDate = new Date();
          dueDate.setDate(dueDate.getDate() + 30);
          order.returnDates.returnDueDate = dueDate;
        }
        // Ne pas « dé-recevoir » une ancienne pièce déjà revenue (ex. passage livré après réception).
        if (!['received', 'inspected_ok', 'inspected_nok'].includes(order.returnStatus)) {
          order.returnStatus = 'pending';
        }
      }
      // Si tous les articles sont exchange_cloning → returnStatus reste 'not_applicable'
    }
  }

  // ─── 3. Mise à jour automatique des cloningDates ───
  if (order.isModified('cloningStatus') && (order.orderType === 'exchange_cloning' || order.orderType === 'standalone_cloning')) {
    if (!order.cloningDates) order.cloningDates = {};

    switch (order.cloningStatus) {
      case 'label_sent':
        if (!order.cloningDates.labelSentAt) order.cloningDates.labelSentAt = new Date();
        break;
      case 'client_piece_received':
        if (!order.cloningDates.clientPieceReceivedAt) order.cloningDates.clientPieceReceivedAt = new Date();
        break;
      case 'cloning_in_progress':
        if (!order.cloningDates.cloningStartedAt) order.cloningDates.cloningStartedAt = new Date();
        break;
      case 'cloning_done':
      case 'cloning_failed':
        if (!order.cloningDates.cloningCompletedAt) order.cloningDates.cloningCompletedAt = new Date();
        break;
    }
  }

  // ─── 4. Mise à jour automatique des returnDates ───
  if (order.isModified('returnStatus') && order.orderType === 'exchange') {
    if (!order.returnDates) order.returnDates = {};

    switch (order.returnStatus) {
      case 'label_sent':
        if (!order.returnDates.returnLabelSentAt) order.returnDates.returnLabelSentAt = new Date();
        break;
      case 'received':
        if (!order.returnDates.returnReceivedAt) order.returnDates.returnReceivedAt = new Date();
        break;
      case 'inspected_ok':
      case 'inspected_nok':
        if (!order.returnDates.returnInspectedAt) order.returnDates.returnInspectedAt = new Date();
        break;
    }
  }

  // ─── 5. Ajout automatique dans statusHistory ───
  // On ajoute une entrée si status, cloningStatus ou returnStatus a changé
  const statusChanged = order.isModified('status');
  const cloningChanged = order.isModified('cloningStatus');
  const returnChanged = order.isModified('returnStatus');

  if ((statusChanged || cloningChanged || returnChanged) && !order.isNew) {
    // Vérifier si la dernière entrée n'est pas identique (éviter doublons)
    const lastEntry = Array.isArray(order.statusHistory) && order.statusHistory.length
      ? order.statusHistory[order.statusHistory.length - 1]
      : null;

    const isSame = lastEntry
      && lastEntry.status === order.status
      && (lastEntry.cloningStatus || null) === (order.cloningStatus || null)
      && (lastEntry.returnStatus || null) === (order.returnStatus || null);

    if (!isSame) {
      // Garde défensive : les vieilles commandes peuvent ne pas avoir le champ statusHistory
      if (!Array.isArray(order.statusHistory)) order.statusHistory = [];
      order.statusHistory.push({
        status: order.status,
        cloningStatus: order.cloningStatus || null,
        returnStatus: order.returnStatus || null,
        changedAt: new Date(),
        changedBy: order._statusChangedBy || '',
        note: order._statusChangeNote || '',
      });
    }
  }

  // Nettoyer les champs temporaires
  delete order._statusChangedBy;
  delete order._statusChangeNote;

  next();
});

orderSchema.index({ userId: 1, createdAt: -1 });
orderSchema.index({ userId: 1, status: 1, createdAt: -1 });
orderSchema.index({ archived: 1, createdAt: -1 });
orderSchema.index(
  { deletedAt: 1 },
  { partialFilterExpression: { deletedAt: { $type: 'date' } } }
);
orderSchema.index({ 'attribution.lastTouch.gclid': 1 });
orderSchema.index({ 'attribution.uploadedToGoogleAdsAt': 1, paymentStatus: 1 });
/* Corrections Google Ads (remboursements, prix d'achat saisi ensuite). */
orderSchema.index({ 'googleAdsConversion.uploadedAt': 1, 'googleAdsConversion.final': 1 });
/* Rattrapage Comptoir : les commandes encaissées pas encore poussées. */
orderSchema.index({ 'comptoir.sentAt': 1, paymentStatus: 1, createdAt: -1 });

module.exports = mongoose.model('Order', orderSchema);
