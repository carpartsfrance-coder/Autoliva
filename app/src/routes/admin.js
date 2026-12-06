/*
 * PERMISSIONS PAR ROUTE :
 * - /admin/parametres             → owner uniquement (team.manage)
 * - /admin/parametres/site        → owner uniquement (settings.site)
 * - /admin/parametres/facturation → owner uniquement (settings.billing)
 * - /admin/parametres/equipe      → owner uniquement (team.manage)
 * - /admin/expedition             → owner uniquement (settings.shipping)
 * - Toutes les autres routes      → tous les admins connectés (owner + employe)
 * - Dashboard KPI financiers      → masqués côté vue pour les employés
 */

const express = require('express');
const mongoose = require('mongoose');

const adminController = require('../controllers/adminController');
const savAdminController = require('../controllers/savAdminController');
const smsSettingsAdminController = require('../controllers/smsSettingsAdminController');
const avisAdminController = require('../controllers/avisAdminController');
const productReviewAdminController = require('../controllers/productReviewAdminController');
const leadTemplatesAdminController = require('../controllers/leadTemplatesAdminController');
const abandonedCartAdminController = require('../controllers/abandonedCartAdminController');
const leadWorkController = require('../controllers/leadWorkController');
const engineQuoteAdminController = require('../controllers/engineQuoteAdminController');
const orderEmailAdminController = require('../controllers/orderEmailAdminController');
const internalNoteAdminController = require('../controllers/internalNoteAdminController');
const blogAdminController = require('../controllers/blogAdminController');
const legalAdminController = require('../controllers/legalAdminController');
const analyticsController = require('../controllers/analyticsController');
const AdminUser = require('../models/AdminUser');
const Order = require('../models/Order');
const ReturnRequest = require('../models/ReturnRequest');
const SavTicket = require('../models/SavTicket');
const { handleProductImageUpload } = require('../middlewares/adminProductUpload');
const { handleBlogCoverUpload, handleBlogMediaUpload } = require('../middlewares/adminBlogUpload');
const { handleInvoiceLogoUpload } = require('../middlewares/adminInvoiceUpload');
const { handleShippingDocUpload } = require('../middlewares/adminShippingDocUpload');
const { handleHeroImageUpload } = require('../middlewares/adminHeroUpload');
const { hasAbility, isOwner, isComptable } = require('../permissions');

const router = express.Router();

function getSafeReturnTo(value) {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/admin')) return null;
  if (value.startsWith('//')) return null;
  return value;
}

async function requireAdminAuth(req, res, next) {
  try {
    if (req.session && req.session.admin) {
      const adminSession = req.session.admin;
      const adminUserId = adminSession && typeof adminSession.adminUserId === 'string' ? adminSession.adminUserId.trim() : '';
      const dbConnected = mongoose.connection.readyState === 1;

      if (dbConnected && adminUserId && mongoose.Types.ObjectId.isValid(adminUserId)) {
        const adminUser = await AdminUser.findById(adminUserId)
          .select('_id email firstName lastName role isActive')
          .lean();

        if (!adminUser || adminUser.isActive === false) {
          delete req.session.admin;
        } else {
          req.session.admin = {
            adminUserId: String(adminUser._id),
            email: adminUser.email,
            firstName: adminUser.firstName,
            lastName: adminUser.lastName,
            role: adminUser.role,
          };

          /* Rôle comptable : aucun accès à /admin/*, on redirige vers son
           * espace dédié /comptable. On laisse passer uniquement les routes
           * de déconnexion et de réinitialisation de mot de passe. */
          if (isComptable(adminUser.role)) {
            const path = req.path || '';
            const isAllowed = path === '/deconnexion' || path.startsWith('/reinitialiser') || path.startsWith('/profil/securite');
            if (!isAllowed) {
              return res.redirect('/comptable');
            }
          }

          /* Injecte les helpers de permissions dans res.locals pour les vues */
          res.locals.hasAbility = (ability) => hasAbility(req.session.admin.role, ability);
          res.locals.isOwner = isOwner(req.session.admin.role);
          res.locals.adminRole = req.session.admin.role;

          return next();
        }
      } else {
        /* BDD non connectée ou pas d'adminUserId — mode fallback */
        const fallbackRole = adminSession.role || 'owner';
        res.locals.hasAbility = (ability) => hasAbility(fallbackRole, ability);
        res.locals.isOwner = isOwner(fallbackRole);
        res.locals.adminRole = fallbackRole;
        return next();
      }
    }

    const accept = req && req.headers && typeof req.headers.accept === 'string' ? req.headers.accept : '';
    if (accept.includes('application/json')) {
      return res.status(401).json({ ok: false, error: 'Session expirée. Veuillez vous reconnecter.', redirect: '/admin/connexion' });
    }
    const returnTo = getSafeReturnTo(req.originalUrl) || '/admin';
    return res.redirect(`/admin/connexion?returnTo=${encodeURIComponent(returnTo)}`);
  } catch (err) {
    return next(err);
  }
}

/**
 * Middleware factory : vérifie qu'un admin connecté possède l'ability requise.
 * À placer APRÈS requireAdminAuth.
 */
function requireAbility(ability) {
  return (req, res, next) => {
    const role = req.session.admin && req.session.admin.role;
    if (!role || !hasAbility(role, ability)) {
      return res.status(403).render('admin/forbidden', {
        admin: req.session.admin,
        pageTitle: 'Accès refusé',
      });
    }
    next();
  };
}

router.get('/connexion', adminController.getAdminLogin);
router.post('/connexion', adminController.postAdminLogin);
router.get('/connexion/2fa', adminController.getAdminLogin2fa);
router.post('/connexion/2fa', adminController.postAdminLogin2fa);
router.post('/deconnexion', adminController.postAdminLogout);

router.get('/reinitialiser', adminController.getAdminResetPassword);
router.post('/reinitialiser', adminController.postAdminResetPassword);

/* Sidebar global data — badge counts injected into every authenticated page */
router.use(async (req, res, next) => {
  /* Seulement pour les PAGES affichées : avant, ces 5 comptages tournaient aussi à
     chaque appel en arrière-plan (boutons AJAX, recherches, téléchargements). Une
     page rendue après un POST garde le menu, sans les pastilles (la vue gère l'absence). */
  const page = req.method === 'GET' && !req.xhr && !String(req.headers.accept || '').includes('application/json');
  if (page && req.session && req.session.admin) {
    try {
      const [pendingOrders, pendingReturns, savActionNeeded, prepOrders, overdueConsignes] = await Promise.all([
        Order.countDocuments({ status: 'pending_payment' }),
        ReturnRequest.countDocuments({ status: 'en_attente' }),
        SavTicket.countDocuments({ statut: { $nin: ['clos', 'refuse', 'resolu_garantie', 'resolu_facture', 'clos_sans_reponse'] } }),
        Order.countDocuments({ status: { $in: ['paid', 'processing'] }, orderType: { $in: ['standard', 'exchange'] }, archived: { $ne: true }, deletedAt: null }),
        Order.countDocuments({ orderType: { $in: ['exchange', 'exchange_cloning'] }, returnStatus: 'overdue', archived: { $ne: true }, deletedAt: null, ...require('../services/retourConsigne').SAUF_CONSIGNE_TOUTE_RECUE }),
      ]);
      res.locals.sidebarPendingCount = pendingOrders;
      res.locals.sidebarReturnsCount = pendingReturns;
      res.locals.sidebarSavCount = savActionNeeded;
      res.locals.sidebarPrepCount = prepOrders;
      res.locals.sidebarConsigneCount = overdueConsignes;
    } catch (e) {
      res.locals.sidebarPendingCount = 0;
      res.locals.sidebarReturnsCount = 0;
      res.locals.sidebarSavCount = 0;
      res.locals.sidebarPrepCount = 0;
      res.locals.sidebarConsigneCount = 0;
    }
  }
  next();
});

router.get('/', requireAdminAuth, adminController.getAdminDashboard);

router.get('/sav', requireAdminAuth, savAdminController.getSavDashboard);
router.get('/sav/tickets', requireAdminAuth, savAdminController.getSavTickets);
router.get('/sav/tickets/:numero', requireAdminAuth, savAdminController.getSavTicketDetail);
router.get('/parametres/sms', requireAdminAuth, requireAbility('settings.site'), smsSettingsAdminController.getSmsSettingsPage);
router.post('/parametres/sms', requireAdminAuth, requireAbility('settings.site'), smsSettingsAdminController.postSmsSettings);
router.post('/parametres/sms/test', requireAdminAuth, requireAbility('settings.site'), smsSettingsAdminController.postSmsTest);
/* Retours de l'enquête de satisfaction. Accessible à TOUT admin (pas
   seulement l'owner) : rappeler un client mécontent est le travail des
   commerciaux, pas un réglage. */
router.get('/avis', requireAdminAuth, avisAdminController.getAvisRetoursPage);
router.post('/avis/:id/traiter', requireAdminAuth, avisAdminController.postTraiterRetour);
/* Avis produits saisis à la main : affichés sur la fiche + étoiles Google. */
router.get('/avis-produits', requireAdminAuth, productReviewAdminController.getListe);
router.get('/avis-produits/nouveau', requireAdminAuth, productReviewAdminController.getNouveau);
router.post('/avis-produits', requireAdminAuth, productReviewAdminController.postCreer);
router.get('/avis-produits/:id', requireAdminAuth, productReviewAdminController.getModifier);
router.post('/avis-produits/:id', requireAdminAuth, productReviewAdminController.postModifier);
router.post('/avis-produits/:id/publication', requireAdminAuth, productReviewAdminController.postPublication);
router.post('/avis-produits/:id/supprimer', requireAdminAuth, productReviewAdminController.postSupprimer);
router.get('/parametres/avis', requireAdminAuth, requireAbility('settings.site'), avisAdminController.getAvisSettingsPage);
router.post('/parametres/avis', requireAdminAuth, requireAbility('settings.site'), avisAdminController.postAvisSettings);
// Éditables par TOUT admin (propriétaire + commerciaux « employe »), comme la
// page « Leads à relancer » d'où viennent ces modèles — pas réservé au owner.
// (Le comptable reste hors /admin.)
router.get('/parametres/modeles-messages', requireAdminAuth, leadTemplatesAdminController.getLeadTemplatesPage);
router.post('/parametres/modeles-messages', requireAdminAuth, leadTemplatesAdminController.postLeadTemplates);
router.post('/parametres/modeles-messages/nouveau', requireAdminAuth, leadTemplatesAdminController.postCreateLeadTemplate);
router.post('/parametres/modeles-messages/:id/supprimer', requireAdminAuth, leadTemplatesAdminController.postDeleteLeadTemplate);
// Reformulation IA (ChatGPT) — partagée : éditeur de modèles + composer leads.
router.post('/api/messages/reformulate', requireAdminAuth, leadTemplatesAdminController.postReformulateMessage);
// Diagnostic import conversions Google Ads (lecture seule, dry-run).
router.get('/api/ads/diagnostic', requireAdminAuth, require('../controllers/adsAdminController').getAdsDiagnostic);
router.get('/parametres/sav', requireAdminAuth, savAdminController.getSavSettings);
router.get('/parametres/audit', requireAdminAuth, savAdminController.getAuditLog);
router.get('/parametres/integrations', requireAdminAuth, savAdminController.getIntegrations);
router.get('/sav/procedures', requireAdminAuth, savAdminController.getSavProcedures);
router.get('/sav/analytics', requireAdminAuth, savAdminController.getAnalytics);
router.get('/analytics/reputation', requireAdminAuth, savAdminController.getReputation);

// Profil - Sécurité (2FA)
router.get('/profil/securite', requireAdminAuth, adminController.getAdminProfileSecurity);
router.post('/profil/securite/2fa/setup', requireAdminAuth, adminController.postSetupTwoFactor);
router.post('/profil/securite/2fa/confirm', requireAdminAuth, adminController.postConfirmTwoFactor);
router.post('/profil/securite/2fa/disable', requireAdminAuth, adminController.postDisableTwoFactor);

router.get('/analytics', requireAdminAuth, analyticsController.getAnalyticsDashboard);
router.post('/analytics/synonyme', requireAdminAuth, analyticsController.postAddSynonym);

router.get('/marketing', requireAdminAuth, adminController.getAdminMarketingPage);

/* /admin/finance : tableau de bord financier (CA, marge, ticket moyen,
 * top produits). Owner uniquement parce que ça expose la marge brute
 * et le coût d'achat fournisseur — pas pour les yeux des employés. */
router.get('/finance', requireAdminAuth, requireAbility('settings.billing'), adminController.getAdminFinancePage);

/* /admin/charges : saisie des charges d'entreprise (loyer, salaires,
 * marketing budget, etc.). Owner only — info confidentielle. */
const expenseController = require('../controllers/expenseController');
router.get('/charges', requireAdminAuth, requireAbility('settings.billing'), expenseController.getListPage);
router.get('/charges/nouvelle', requireAdminAuth, requireAbility('settings.billing'), expenseController.getNewForm);
router.post('/charges/nouvelle', requireAdminAuth, requireAbility('settings.billing'), expenseController.postCreate);
router.get('/charges/:id', requireAdminAuth, requireAbility('settings.billing'), expenseController.getEditForm);
router.post('/charges/:id', requireAdminAuth, requireAbility('settings.billing'), expenseController.postUpdate);
router.post('/charges/:id/supprimer', requireAdminAuth, requireAbility('settings.billing'), expenseController.postDelete);

// Suivi des visiteurs (SUIVI_COMPLET, services/suiviComplet.js) — 404 sans la variable.
const suiviCompletController = require('../controllers/suiviCompletController');
router.get('/suivi', requireAdminAuth, suiviCompletController.getListe);
router.get('/suivi/lecteur.js', requireAdminAuth, suiviCompletController.getLecteurJs);
router.get('/suivi/lecteur.css', requireAdminAuth, suiviCompletController.getLecteurCss);
router.get('/suivi/v/:vid', requireAdminAuth, suiviCompletController.getVisiteur);
router.get('/suivi/s/:sid/replay', requireAdminAuth, suiviCompletController.getReplay);
router.post('/suivi/effacer', requireAdminAuth, suiviCompletController.postEffacer);
router.post('/suivi/testeur', requireAdminAuth, suiviCompletController.postTesteur);

router.get('/visiteurs', requireAdminAuth, adminController.getAdminVisitorsListPage);
router.get('/visiteurs/:sessionId', requireAdminAuth, adminController.getAdminVisitorDetailPage);
router.get('/visiteurs/:sessionId/events', requireAdminAuth, adminController.getAdminVisitorEventsApi);

router.get('/preparation', requireAdminAuth, adminController.getAdminPreparation);
router.get('/consignes', requireAdminAuth, adminController.getAdminConsignes);
router.get('/commandes', requireAdminAuth, adminController.getAdminOrdersPage);
/* Suppression DÉFINITIVE groupée (sans corbeille, factures comprises). Plus
   aucun bouton ne l'appelle (la liste utilise corbeille-multi, restaurable),
   mais la route restait ouverte à tout admin, employés compris. Réservée
   au propriétaire (rôle « * ») : 'orders.deleteDefinitive' n'est donné à
   aucun autre rôle. */
router.post('/commandes/supprimer-multi', requireAdminAuth, requireAbility('orders.deleteDefinitive'), adminController.postAdminBulkDeleteOrders);
// Liste « files » : corbeille groupée (restaurable) et étiquettes réunies en un PDF.
router.post('/commandes/corbeille-multi', requireAdminAuth, adminController.postAdminBulkTrashOrders);
router.get('/commandes/etiquettes.pdf', requireAdminAuth, adminController.getAdminOrdersLabelsPdf);
router.post('/commandes/sync-suivi', requireAdminAuth, adminController.postAdminSyncShipmentTracking);
router.get('/commandes/jumingo-debug', requireAdminAuth, adminController.getAdminJumingoDebug);
router.get('/commandes/nouvelle', requireAdminAuth, adminController.getAdminNewOrderPage);
router.get('/commandes/:orderId', requireAdminAuth, adminController.getAdminOrderDetailPage);
router.post('/commandes/:orderId/statut', requireAdminAuth, adminController.postAdminUpdateOrderStatus);
// Action suivante en un clic depuis la liste, et ligne à jour après une saisie dans le panneau.
router.post('/commandes/:orderId/avancer', requireAdminAuth, adminController.postAdminAvancerCommande);
router.get('/commandes/:orderId/ligne', requireAdminAuth, adminController.getAdminOrderRow);
router.post('/commandes/:orderId/livraison-prevue', requireAdminAuth, adminController.postAdminDeliveryEstimate);
router.post('/commandes/:orderId/type', requireAdminAuth, adminController.postAdminUpdateOrderType);
/* Demande d'avis GOOGLE sur UNE commande (bouton du détail) : contenu
   prérempli, puis envoi par le canal choisi. Remplace Skeepers, retiré en
   octobre 2026 — c'est nous qui envoyons, donc l'envoi est constatable. */
router.get('/commandes/:orderId/avis', requireAdminAuth, avisAdminController.getAvisCommande);
router.post('/commandes/:orderId/avis/email', requireAdminAuth, avisAdminController.postAvisEmail);
router.post('/commandes/:orderId/avis/sms', requireAdminAuth, avisAdminController.postAvisSms);
router.post('/commandes/:orderId/avis/whatsapp', requireAdminAuth, avisAdminController.postAvisWhatsapp);
// Approvisionnement de la pièce (édition inline depuis la liste + form détail)
router.post('/commandes/:orderId/sourcing', requireAdminAuth, adminController.postAdminUpdateOrderSourcing);
// Régime de TVA de la vente (normal 20 % par défaut, marge décidée au cas par cas)
// `handleShippingDocUpload` : le même formulaire porte la facture d'achat en
// pièce jointe. Il laisse passer les requêtes non-multipart sans rien changer.
router.post('/commandes/:orderId/tva', requireAdminAuth, handleShippingDocUpload, adminController.postAdminUpdateOrderVatScheme);
router.get('/commandes/:orderId/facture-achat', requireAdminAuth, adminController.getAdminOrderPurchaseInvoice);
router.post('/commandes/:orderId/facture-achat/supprimer', requireAdminAuth, adminController.postAdminDeleteOrderPurchaseInvoice);
router.post('/commandes/:orderId/consigne/recu', requireAdminAuth, adminController.postAdminMarkOrderConsigneReceived);
router.post('/commandes/:orderId/rembourser', requireAdminAuth, requireAbility('orders.refund'), adminController.postAdminRefundOrder);
router.post('/commandes/:orderId/consigne/rembourser', requireAdminAuth, requireAbility('orders.refund'), adminController.postAdminRefundConsigne);
router.post('/commandes/:orderId/avoir', requireAdminAuth, requireAbility('orders.refund'), adminController.postAdminCreateCreditNote);
router.get('/commandes/:orderId/avoir/:creditNoteNumber/pdf', requireAdminAuth, requireAbility('orders.refund'), adminController.getAdminOrderCreditNotePdf);
router.post('/commandes/:orderId/preparation', requireAdminAuth, adminController.postAdminPreparationState);
router.post('/commandes/:orderId/jumingo/preparer', requireAdminAuth, adminController.postAdminPrepareJumingoLabel);
router.post('/commandes/:orderId/jumingo/acheter', requireAdminAuth, adminController.postAdminBuyJumingoLabel);
router.post('/commandes/:orderId/jumingo/finaliser', requireAdminAuth, adminController.postAdminFinalizeJumingoLabel);
router.post('/commandes/:orderId/suivi', requireAdminAuth, handleShippingDocUpload, adminController.postAdminAddOrderShipment);
router.get('/commandes/:orderId/suivi/:shipmentId/document', requireAdminAuth, adminController.getAdminShipmentDocument);
router.post('/commandes/:orderId/suivi/:shipmentId/supprimer', requireAdminAuth, adminController.postAdminDeleteOrderShipment);
router.post('/commandes/:orderId/documents', requireAdminAuth, handleShippingDocUpload, adminController.postAdminUploadOrderDocument);
router.get('/commandes/:orderId/documents/:docId/view', requireAdminAuth, adminController.getAdminOrderDocument);
router.get('/commandes/:orderId/documents/:docId/download', requireAdminAuth, adminController.getAdminOrderDocumentDownload);
router.post('/commandes/:orderId/documents/:docId/supprimer', requireAdminAuth, adminController.postAdminDeleteOrderDocument);
router.post('/commandes/:orderId/supprimer', requireAdminAuth, adminController.postAdminDeleteOrder);
router.post('/commandes/:orderId/supprimer-definitivement', requireAdminAuth, adminController.postAdminHardDeleteOrder);
router.post('/commandes/:orderId/restaurer', requireAdminAuth, adminController.postAdminRestoreOrder);
router.post('/commandes/:orderId/archiver', requireAdminAuth, adminController.postAdminArchiveOrder);
router.post('/commandes/:orderId/desarchiver', requireAdminAuth, adminController.postAdminUnarchiveOrder);
router.post('/commandes/:orderId/scalapay/recapture', requireAdminAuth, adminController.postAdminRecaptureScalapayOrder);
router.post('/commandes/:orderId/retour', requireAdminAuth, adminController.postAdminCreateReturnFromOrder);
router.get('/commandes/:orderId/email/preview/:type', requireAdminAuth, orderEmailAdminController.getEmailPreview);
router.post('/commandes/:orderId/email/resend', requireAdminAuth, orderEmailAdminController.postResendEmail);

router.get('/catalogue', requireAdminAuth, adminController.getAdminCatalogPage);
router.get('/categories', requireAdminAuth, adminController.getAdminCategoriesPage);
router.get('/categories/nettoyage', requireAdminAuth, adminController.getAdminCategoryCleanupPage);
router.post('/categories/nettoyage/fusion', requireAdminAuth, adminController.postAdminCategoryMerge);
router.post('/categories', requireAdminAuth, adminController.postAdminCreateCategory);
router.post('/categories/supprimer-multi', requireAdminAuth, adminController.postAdminBulkDeleteCategories);
router.post('/categories/:categoryId', requireAdminAuth, adminController.postAdminUpdateCategory);
router.post('/categories/:categoryId/toggle', requireAdminAuth, adminController.postAdminToggleCategory);
router.post('/categories/:categoryId/supprimer', requireAdminAuth, adminController.postAdminDeleteCategory);

/* SEO landings véhicule (/pieces-auto/:make[/:model[/:type]]) */
const adminVehicleLandingController = require('../controllers/adminVehicleLandingController');
router.get('/landings-vehicule', requireAdminAuth, requireAbility('settings.site'), adminVehicleLandingController.listLandings);
router.get('/landings-vehicule/:id', requireAdminAuth, requireAbility('settings.site'), adminVehicleLandingController.getLandingEdit);
router.post('/landings-vehicule', requireAdminAuth, requireAbility('settings.site'), adminVehicleLandingController.postLandingSave);
router.post('/landings-vehicule/:id/supprimer', requireAdminAuth, requireAbility('settings.site'), adminVehicleLandingController.postLandingDelete);

router.get('/vehicules', requireAdminAuth, adminController.getAdminVehicleMakesPage);
router.post('/vehicules', requireAdminAuth, adminController.postAdminCreateVehicleMake);
router.post('/vehicules/:makeId', requireAdminAuth, adminController.postAdminUpdateVehicleMake);
router.post('/vehicules/:makeId/supprimer', requireAdminAuth, adminController.postAdminDeleteVehicleMake);
router.post('/vehicules/:makeId/modeles', requireAdminAuth, adminController.postAdminAddVehicleModel);
router.post('/vehicules/:makeId/modeles/:modelId', requireAdminAuth, adminController.postAdminUpdateVehicleModel);
router.post('/vehicules/:makeId/modeles/:modelId/supprimer', requireAdminAuth, adminController.postAdminDeleteVehicleModel);

/* Expédition — owner uniquement */
router.get('/expedition', requireAdminAuth, requireAbility('settings.shipping'), adminController.getAdminShippingClassesPage);
router.post('/expedition', requireAdminAuth, requireAbility('settings.shipping'), adminController.postAdminCreateShippingClass);
router.post('/expedition/:classId', requireAdminAuth, requireAbility('settings.shipping'), adminController.postAdminUpdateShippingClass);
router.post('/expedition/:classId/supprimer', requireAdminAuth, requireAbility('settings.shipping'), adminController.postAdminDeleteShippingClass);

router.get('/catalogue/options', requireAdminAuth, adminController.getAdminProductOptionTemplatesPage);
router.post('/catalogue/options', requireAdminAuth, adminController.postAdminCreateProductOptionTemplate);
router.post('/catalogue/options/:templateId', requireAdminAuth, adminController.postAdminUpdateProductOptionTemplate);
router.post('/catalogue/options/:templateId/toggle', requireAdminAuth, adminController.postAdminToggleProductOptionTemplate);

// Bibliothèque de blocs d'information réutilisables
router.get('/catalogue/blocs', requireAdminAuth, adminController.getAdminInfoBlocksPage);
router.post('/catalogue/blocs', requireAdminAuth, adminController.postAdminCreateInfoBlock);
router.post('/catalogue/blocs/:blockId', requireAdminAuth, adminController.postAdminUpdateInfoBlock);
router.post('/catalogue/blocs/:blockId/toggle', requireAdminAuth, adminController.postAdminToggleInfoBlock);
router.post('/catalogue/blocs/:blockId/supprimer', requireAdminAuth, adminController.postAdminDeleteInfoBlock);
router.post('/api/products/generate-draft', requireAdminAuth, adminController.postAdminGenerateProductDraft);
router.get('/api/products/generate-draft/:jobId', requireAdminAuth, adminController.getAdminGenerateProductDraftStatus);
router.post('/api/products/generate-draft/:jobId/cancel', requireAdminAuth, adminController.postAdminCancelProductDraft);
router.post('/api/products/generate-draft/cancel-all', requireAdminAuth, adminController.postAdminCancelAllProductDrafts);

// Import produits par JSON (tableau de produits à clés FR) + rapport d'erreurs.
router.post('/api/products/import', requireAdminAuth, adminController.postAdminImportProducts);

router.get('/catalogue/nouveau', requireAdminAuth, adminController.getAdminNewProductPage);
router.post('/catalogue/nouveau', requireAdminAuth, handleProductImageUpload, adminController.postAdminCreateProduct);
router.post('/catalogue/generer-ia-multi', requireAdminAuth, adminController.postAdminBulkGenerateProductDrafts);
router.post('/catalogue/supprimer-multi', requireAdminAuth, adminController.postAdminBulkDeleteProducts);
router.post('/catalogue/modifier-multi', requireAdminAuth, adminController.postAdminBulkUpdateProducts);
router.get('/catalogue/:productId', requireAdminAuth, adminController.getAdminEditProductPage);
router.post('/catalogue/:productId', requireAdminAuth, handleProductImageUpload, adminController.postAdminUpdateProduct);
router.post('/catalogue/:productId/supprimer', requireAdminAuth, adminController.postAdminDeleteProduct);
router.post('/catalogue/:productId/dupliquer', requireAdminAuth, adminController.postAdminDuplicateProduct);
// Export d'une fiche au format JSON d'import (modèle réutilisable).
router.get('/catalogue/:productId/export', requireAdminAuth, adminController.getAdminExportProduct);

/* Édition inline du prix d'achat HT depuis /admin/finance (owner uniquement
 * via settings.billing, comme la page finance elle-même). */
router.post('/api/produits/:productId/cost', requireAdminAuth, requireAbility('settings.billing'), adminController.postAdminUpdateProductCostInline);

const adminProductSearchHandler = typeof blogAdminController.getAdminProductSearchApi === 'function'
  ? blogAdminController.getAdminProductSearchApi
  : (req, res) => res.status(501).json({ ok: false, items: [], error: 'Recherche produits non disponible.' });
router.get('/api/products/search', requireAdminAuth, adminProductSearchHandler);
router.get('/api/produits/search', requireAdminAuth, adminProductSearchHandler);
const adminBlogSearchHandler = typeof blogAdminController.getAdminBlogPostSearchApi === 'function'
  ? blogAdminController.getAdminBlogPostSearchApi
  : (req, res) => res.status(501).json({ ok: false, items: [], error: 'Recherche blog non disponible.' });
router.get('/api/blog/search', requireAdminAuth, adminBlogSearchHandler);

router.get('/api/clients/search', requireAdminAuth, adminController.getAdminClientSearchApi);
router.post('/api/clients', requireAdminAuth, adminController.postAdminCreateClientApi);
router.post('/api/commandes/manuelle', requireAdminAuth, adminController.postAdminCreateManualOrder);
router.post('/api/commandes/:orderId/valider-brouillon', requireAdminAuth, adminController.postAdminValidateDraftOrder);
router.get('/api/commandes/:orderId/timeline', requireAdminAuth, adminController.getAdminOrderTimelineApi);
router.post('/api/commandes/:orderId/advance', requireAdminAuth, adminController.postAdminAdvanceOrder);
router.get('/api/alerts', requireAdminAuth, adminController.getAdminAlertsApi);

router.get('/clients', requireAdminAuth, adminController.getAdminClientsPage);
router.get('/clients/:userId', requireAdminAuth, adminController.getAdminClientDetailPage);
router.post('/clients/:userId/remise', requireAdminAuth, adminController.postAdminUpdateClientDiscount);

/**
 * /admin/activite-panier = page unifiée "Leads à relancer"
 * Lit AbandonedCart (incluant guests, contacts, devis, newsletter).
 */
router.get('/activite-panier', requireAdminAuth, abandonedCartAdminController.getAdminLeadsPage);
router.get('/activite-panier/:id', requireAdminAuth, abandonedCartAdminController.getAdminLeadDetail);

/* Endpoints d'action sur un lead */
router.get('/api/leads/templates', requireAdminAuth, abandonedCartAdminController.getAdminLeadTemplates);
router.post('/api/leads/:id/email', requireAdminAuth, abandonedCartAdminController.postLeadSendEmail);
router.post('/api/leads/:id/email/preview', requireAdminAuth, abandonedCartAdminController.postLeadEmailPreview);
router.post('/api/leads/:id/sms', requireAdminAuth, abandonedCartAdminController.postLeadSendSms);
router.post('/api/leads/:id/whatsapp', requireAdminAuth, abandonedCartAdminController.postLeadWhatsApp);
router.post('/api/leads/:id/status', requireAdminAuth, abandonedCartAdminController.postLeadSetStatus);
router.post('/api/leads/:id/note', requireAdminAuth, abandonedCartAdminController.postLeadAddNote);
/* File de travail : prise en charge, résultat d'appel, prochaine action, clôture */
router.post('/api/leads/:id/prendre', requireAdminAuth, leadWorkController.postPrendre);
router.post('/api/leads/:id/appel', requireAdminAuth, leadWorkController.postAppel);
router.post('/api/leads/:id/prochaine-action', requireAdminAuth, leadWorkController.postProchaineAction);
router.post('/api/leads/:id/cloturer', requireAdminAuth, leadWorkController.postCloturer);
/* File de travail : ce qui est arrivé depuis l'affichage, et les actions en
   lot. Aucune route /api/leads/:id/ ne finit par « nouveautes », et « lot »
   n'est pas un identifiant valide : pas de collision avec les routes ci-dessus. */
router.get('/api/leads/file/nouveautes', requireAdminAuth, leadWorkController.getNouveautes);
router.post('/api/leads/lot', requireAdminAuth, leadWorkController.postLot);

/* ──────────────────────────────────────────────────────────────────────
 * /admin/devis-moteurs — workflow commercial dédié moteurs d'occasion
 * (extrait des leads avec captureSource = 'landing_moteurs')
 * ────────────────────────────────────────────────────────────────────── */
const multer = require('multer');
const engineQuotePhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }, // 12 MB max par photo
  fileFilter: (req, file, cb) => {
    const ok = /^image\/(jpeg|png|webp|heic|heif)$/.test(file.mimetype);
    cb(ok ? null : new Error('Format image non supporté'), ok);
  },
});
router.get('/devis-moteurs', requireAdminAuth, engineQuoteAdminController.getEngineQuotesList);
router.get('/devis-moteurs/conversion', requireAdminAuth, engineQuoteAdminController.getEngineQuoteFunnel);
router.get('/devis-moteurs/nouveau', requireAdminAuth, engineQuoteAdminController.getEngineQuoteNew);
router.post('/devis-moteurs/nouveau', requireAdminAuth, engineQuoteAdminController.postCreateEngineQuote);
router.get('/devis-moteurs/:id', requireAdminAuth, engineQuoteAdminController.getEngineQuoteDetail);
router.post('/devis-moteurs/:id/status', requireAdminAuth, engineQuoteAdminController.postChangeStatus);
router.post('/devis-moteurs/:id/engine', requireAdminAuth, engineQuoteAdminController.postUpdateEngine);
router.post('/devis-moteurs/:id/stock', requireAdminAuth, engineQuoteAdminController.postUpdateStock);
router.post('/devis-moteurs/:id/pricing', requireAdminAuth, engineQuoteAdminController.postUpdatePricing);
router.post('/devis-moteurs/:id/note', requireAdminAuth, engineQuoteAdminController.postAddNote);
router.post('/devis-moteurs/:id/archive', requireAdminAuth, engineQuoteAdminController.postSetArchive);
router.post('/devis-moteurs/:id/delete', requireAdminAuth, engineQuoteAdminController.postDelete);
router.post('/devis-moteurs/:id/expedition', requireAdminAuth, engineQuoteAdminController.postShipment);
router.post('/devis-moteurs/:id/photo/:category', requireAdminAuth, engineQuotePhotoUpload.array('photo', 10), engineQuoteAdminController.postUploadPhoto);
router.post('/devis-moteurs/:id/photo/:category/:photoId/delete', requireAdminAuth, engineQuoteAdminController.postDeletePhoto);
router.post('/devis-moteurs/:id/preview-pdf', requireAdminAuth, engineQuoteAdminController.postPreviewPdf);
router.post('/devis-moteurs/:id/preview-email', requireAdminAuth, engineQuoteAdminController.postPreviewEmail);
router.get('/devis-moteurs/:id/preview-mail/:type', requireAdminAuth, engineQuoteAdminController.getPreviewMail);
router.post('/devis-moteurs/:id/send-quote', requireAdminAuth, engineQuoteAdminController.postSendQuote);

router.get('/codes-promo', requireAdminAuth, adminController.getAdminPromoCodesPage);
router.post('/codes-promo', requireAdminAuth, adminController.postAdminCreatePromoCode);
router.post('/codes-promo/:promoId', requireAdminAuth, adminController.postAdminUpdatePromoCode);
router.post('/codes-promo/:promoId/supprimer', requireAdminAuth, adminController.postAdminDeletePromoCode);

/* /admin/relances : redirige vers la page unifiée /admin/activite-panier (rétro-compat) */
router.get('/relances', requireAdminAuth, (req, res) => {
  const qs = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
  return res.redirect(301, '/admin/activite-panier' + qs);
});
router.get('/relances/:cartId', requireAdminAuth, (req, res) => {
  return res.redirect(301, '/admin/activite-panier/' + encodeURIComponent(req.params.cartId));
});
router.post('/relances/:cartId/relancer', requireAdminAuth, abandonedCartAdminController.postAdminManualReminder);

router.get('/retours', requireAdminAuth, adminController.getAdminReturnsPage);
router.get('/retours/:returnId', requireAdminAuth, adminController.getAdminReturnDetailPage);
router.post('/retours/:returnId/statut', requireAdminAuth, adminController.postAdminUpdateReturnStatus);
router.post('/retours/:returnId/note', requireAdminAuth, adminController.postAdminUpdateReturnNote);

router.get('/blog', requireAdminAuth, blogAdminController.getAdminBlogPostsPage);
router.get('/blog/nouveau', requireAdminAuth, blogAdminController.getAdminNewBlogPostPage);
router.post('/blog/nouveau', requireAdminAuth, handleBlogCoverUpload, blogAdminController.postAdminCreateBlogPost);
router.get('/blog/:postId', requireAdminAuth, blogAdminController.getAdminEditBlogPostPage);
router.post('/blog/:postId', requireAdminAuth, handleBlogCoverUpload, blogAdminController.postAdminUpdateBlogPost);
router.post('/blog/:postId/supprimer', requireAdminAuth, blogAdminController.postAdminDeleteBlogPost);

router.post('/api/blog/upload', requireAdminAuth, handleBlogMediaUpload, blogAdminController.postAdminBlogMediaUploadApi);

router.get('/pages-legales', requireAdminAuth, legalAdminController.getAdminLegalPages);
router.get('/pages-legales/:slug', requireAdminAuth, legalAdminController.getAdminEditLegalPage);
router.post('/pages-legales/:slug', requireAdminAuth, legalAdminController.postAdminUpdateLegalPage);

/* Paramètres — owner uniquement */
router.get('/parametres', requireAdminAuth, requireAbility('team.manage'), adminController.getAdminSettingsPage);
router.post('/parametres/equipe', requireAdminAuth, requireAbility('team.manage'), adminController.postAdminCreateBackofficeUser);
router.post('/parametres/equipe/:adminUserId/toggle', requireAdminAuth, requireAbility('team.manage'), adminController.postAdminToggleBackofficeUser);
router.post('/parametres/equipe/:adminUserId/nom', requireAdminAuth, requireAbility('team.manage'), adminController.postAdminUpdateBackofficeUserName);
router.post('/parametres/equipe/:adminUserId/mot-de-passe', requireAdminAuth, requireAbility('team.manage'), adminController.postAdminResetBackofficeUserPassword);
router.post('/parametres/mot-de-passe', requireAdminAuth, adminController.postAdminChangeOwnPassword);
router.get('/parametres/facturation', requireAdminAuth, requireAbility('settings.billing'), adminController.getAdminInvoiceSettingsPage);
router.post('/parametres/facturation', requireAdminAuth, requireAbility('settings.billing'), handleInvoiceLogoUpload, adminController.postAdminInvoiceSettings);
router.get('/parametres/site', requireAdminAuth, requireAbility('settings.site'), adminController.getAdminSiteSettingsPage);
router.post('/parametres/site', requireAdminAuth, requireAbility('settings.site'), adminController.postAdminSiteSettings);

router.get('/parametres/hero', requireAdminAuth, requireAbility('settings.site'), adminController.getAdminHeroSettingsPage);
router.post('/parametres/hero', requireAdminAuth, requireAbility('settings.site'), adminController.postAdminHeroSettings);
router.post('/parametres/hero/upload', requireAdminAuth, requireAbility('settings.site'), handleHeroImageUpload, adminController.postAdminHeroUploadImage);

router.get('/parametres/produits-vedette', requireAdminAuth, requireAbility('settings.site'), adminController.getAdminFeaturedProductsPage);
router.post('/parametres/produits-vedette', requireAdminAuth, requireAbility('settings.site'), adminController.postAdminFeaturedProducts);

router.get('/api/notes', requireAdminAuth, internalNoteAdminController.listNotes);
router.post('/api/notes', requireAdminAuth, internalNoteAdminController.createNote);
router.put('/api/notes/:id', requireAdminAuth, internalNoteAdminController.updateNote);
router.delete('/api/notes/:id', requireAdminAuth, internalNoteAdminController.deleteNote);
router.patch('/api/notes/:id/pin', requireAdminAuth, internalNoteAdminController.togglePin);
router.patch('/api/notes/:id/important', requireAdminAuth, internalNoteAdminController.toggleImportant);

module.exports = router;
