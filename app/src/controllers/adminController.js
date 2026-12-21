const mongoose = require('mongoose');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const Category = require('../models/Category');
const ReturnRequest = require('../models/ReturnRequest');
const PromoCode = require('../models/PromoCode');
const PromoRedemption = require('../models/PromoRedemption');
const savCommande = require('../services/savCommande');
const VehicleMake = require('../models/VehicleMake');
const ShippingClass = require('../models/ShippingClass');
const ProductOptionTemplate = require('../models/ProductOptionTemplate');
const InfoBlock = require('../models/InfoBlock');
const ProductDraftGeneration = require('../models/ProductDraftGeneration');
const InternalNote = require('../models/InternalNote');

const track17 = require('../services/track17');
const emailService = require('../services/emailService');
const smsService = require('../services/smsService');
const invoiceSettings = require('../services/invoiceSettings');
const siteSettings = require('../services/siteSettings');
const productOptions = require('../services/productOptions');
const mediaStorage = require('../services/mediaStorage');
const importImages = require('../services/importImages');
const productDocStorage = require('../services/productDocStorage');
const adminUsers = require('../services/adminUsers');
const AdminUser = require('../models/AdminUser');
const CartEvent = require('../models/CartEvent');
const openaiProductGenerator = require('../services/openaiProductGenerator');
const comptoir = require('../services/comptoir');
const { getSiteUrlFromEnv } = require('../services/siteUrl');
const { getNextOrderNumber } = require('../services/orderNumber');
const { formatAttribution } = require('../services/attributionDisplay');
const { getMarketingDashboardData } = require('../services/marketingAggregations');
const { listRecentSessions, getSessionTimeline } = require('../services/visitorTimeline');
const { hasAbility, getRoleLabel, isComptable, defaultLandingForRole, ROLES } = require('../permissions');
const brand = require('../config/brand');
const sourcingStatus = require('../config/sourcingStatus');
const commandesFiles = require('../services/commandesFiles');
const { identifiantsVehicule } = require('../services/vehiculeCommande');
const vatScheme = require('../services/vatScheme');
const purchaseInvoice = require('../services/purchaseInvoice');
/* Politique d'indexation (plan de reprise SEO du 14/09/2026, action A5.7) :
   choix d'indexation fiche par fiche, et fiches nées en noindex quand elles
   arrivent par lot d'import. */
const seoIndexPolicy = require('../services/seoIndexPolicy');
/* Slug d'une nouvelle fiche : accents retirés, jamais remplacés par un tiret
   (audit SEO du 11/11/2026, problème 13). */
const { slugNouvelleFiche } = require('../services/slugNouvelleFiche');

const ADMIN_LOGIN_BUCKETS = new Map();
const ADMIN_RESET_BUCKETS = new Map();
const ADMIN_AI_PRODUCT_BUCKETS = new Map();
const ADMIN_AI_PRODUCT_LIMIT = 60;
const ADMIN_AI_PRODUCT_WINDOW_MS = 10 * 60 * 1000;
const PRODUCT_DRAFT_QUEUE_CONCURRENCY = 1;
const PRODUCT_DRAFT_BATCH_MAX = 50;

let activeProductDraftQueueWorkers = 0;
let productDraftQueueScheduled = false;
const activeProductDraftAbortControllers = new Map();

function buildAiProfileViewData() {
  return {
    aiSingleProfiles: openaiProductGenerator.getAiGenerationProfilesByScope('single'),
    defaultAiSingleProfileKey: openaiProductGenerator.getDefaultAiGenerationProfileKey('single'),
    aiBatchProfiles: openaiProductGenerator.getAiGenerationProfilesByScope('batch'),
    defaultAiBatchProfileKey: openaiProductGenerator.getDefaultAiGenerationProfileKey('batch'),
    batchDraftMax: PRODUCT_DRAFT_BATCH_MAX,
  };
}

function getClientIp(req) {
  const xfwd = req && req.headers ? req.headers['x-forwarded-for'] : null;
  const fromHeader = Array.isArray(xfwd) ? xfwd[0] : typeof xfwd === 'string' ? xfwd.split(',')[0] : '';
  const candidate = getTrimmedString(fromHeader) || (req && req.ip ? String(req.ip) : '');
  return candidate || 'unknown';
}

function consumeRateLimit(buckets, key, { limit, windowMs, units } = {}) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 20;
  const safeWindowMs = Number.isFinite(windowMs) ? Math.max(1000, Math.floor(windowMs)) : 10 * 60 * 1000;
  const safeUnits = Number.isFinite(units) ? Math.max(1, Math.floor(units)) : 1;
  const now = Date.now();
  const entry = buckets.get(key);

  if (!entry || typeof entry.resetAt !== 'number' || now >= entry.resetAt) {
    buckets.set(key, { count: safeUnits, resetAt: now + safeWindowMs });
    return { limited: safeUnits > safeLimit, remaining: Math.max(0, safeLimit - safeUnits) };
  }

  entry.count += safeUnits;
  const remaining = Math.max(0, safeLimit - entry.count);
  return { limited: entry.count > safeLimit, remaining };
}

const ADMIN_CREDENTIALS_FILE = path.join(__dirname, '..', '..', '.admin-credentials.json');

function slugify(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

function normalizeEnvString(value) {
  if (typeof value !== 'string') return '';
  let v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v;
}

function isChecked(value) {
  return value === true || value === 'true' || value === 'on' || value === '1';
}

function readAdminCredentialsFile() {
  try {
    if (!fs.existsSync(ADMIN_CREDENTIALS_FILE)) return null;
    const raw = fs.readFileSync(ADMIN_CREDENTIALS_FILE, 'utf8');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;

    const salt = parsed && parsed.password && typeof parsed.password.salt === 'string'
      ? parsed.password.salt
      : '';
    const hash = parsed && parsed.password && typeof parsed.password.hash === 'string'
      ? parsed.password.hash
      : '';

    if (!salt || !hash) return null;
    return { salt, hash };
  } catch (err) {
    return null;
  }
}

async function postAdminBulkGenerateProductDrafts(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const safeReturnTo = getSafeAdminReturnTo(req.body && req.body.returnTo, '/admin/catalogue');
    const aiProfile = openaiProductGenerator.normalizeAiGenerationProfile(req.body && req.body.aiProfile, { scope: 'batch' });
    const aiProfileMeta = openaiProductGenerator.getAiGenerationProfileMeta(aiProfile, { scope: 'batch' });

    if (!dbConnected) {
      req.session.adminCatalogError = 'La base de données n’est pas disponible. Réessayez dans quelques instants.';
      return res.redirect(safeReturnTo);
    }

    const uniqueIds = parseAdminSelectedIds(req.body && (req.body.productIds || req.body.productId || req.body.ids));
    if (!uniqueIds.length) {
      req.session.adminCatalogError = 'Aucun produit sélectionné pour la génération IA.';
      return res.redirect(safeReturnTo);
    }

    if (uniqueIds.length > PRODUCT_DRAFT_BATCH_MAX) {
      req.session.adminCatalogError = `Vous pouvez lancer jusqu’à ${PRODUCT_DRAFT_BATCH_MAX} produits à la fois pour garder une génération stable.`;
      return res.redirect(safeReturnTo);
    }

    const validIds = uniqueIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!validIds.length) {
      req.session.adminCatalogError = 'Sélection invalide.';
      return res.redirect(safeReturnTo);
    }

    const selectedProducts = await Product.find({ _id: { $in: validIds } })
      .select('_id name sku brand category compatibleReferences')
      .lean();

    if (!selectedProducts.length) {
      req.session.adminCatalogError = 'Aucun produit trouvé.';
      return res.redirect(safeReturnTo);
    }

    const orderedProducts = validIds
      .map((id) => selectedProducts.find((product) => String(product._id) === String(id)))
      .filter(Boolean);

    const adminUserId = getAdminUserIdFromRequest(req);
    const sourceNotes = getTrimmedString(req.body && req.body.bulkAiSourceNotes);
    const activeJobs = await ProductDraftGeneration.find({
      productId: { $in: orderedProducts.map((product) => product._id) },
      status: { $in: ['queued', 'processing'] },
      adminUserId: adminUserId || null,
    })
      .select('productId')
      .lean();

    const activeProductIds = new Set(activeJobs.map((job) => String(job.productId)));
    const jobsToCreate = [];
    let skippedActiveCount = 0;
    let skippedEmptyCount = 0;

    for (const product of orderedProducts) {
      const productId = String(product._id);
      if (activeProductIds.has(productId)) {
        skippedActiveCount += 1;
        continue;
      }

      const payload = buildProductDraftPayloadFromProduct(product, { sourceNotes, profile: aiProfile });
      if (!hasProductDraftPayloadContent(payload)) {
        skippedEmptyCount += 1;
        continue;
      }

      jobsToCreate.push({
        productId: product._id,
        adminUserId,
        status: 'queued',
        requestPayload: payload,
      });
    }

    if (!jobsToCreate.length) {
      req.session.adminCatalogError = skippedActiveCount
        ? 'Des générations IA sont déjà en cours pour les produits sélectionnés.'
        : 'Impossible de lancer l’IA : les produits sélectionnés ne contiennent pas assez d’informations de base.';
      return res.redirect(safeReturnTo);
    }

    const rate = consumeRateLimit(ADMIN_AI_PRODUCT_BUCKETS, getClientIp(req), {
      limit: ADMIN_AI_PRODUCT_LIMIT,
      windowMs: ADMIN_AI_PRODUCT_WINDOW_MS,
      units: jobsToCreate.length,
    });

    if (rate.limited) {
      req.session.adminCatalogError = 'Trop de demandes IA en peu de temps. Merci de patienter quelques minutes puis de réessayer.';
      return res.redirect(safeReturnTo);
    }

    const createdJobs = await ProductDraftGeneration.insertMany(jobsToCreate);
    scheduleProductDraftQueue();

    const launchedCount = Array.isArray(createdJobs) ? createdJobs.length : 0;
    const details = [];
    if (skippedActiveCount) details.push(`${skippedActiveCount} déjà en cours`);
    if (skippedEmptyCount) details.push(`${skippedEmptyCount} sans assez d’informations`);

    req.session.adminCatalogSuccess = `${launchedCount} brouillon(s) IA lancé(s) en mode ${aiProfileMeta.label.toLowerCase()}. Ouvre ensuite chaque fiche produit pour relire et appliquer la proposition.${details.length ? ` (${details.join(' • ')})` : ''}`;
    return res.redirect(safeReturnTo);
  } catch (err) {
    return next(err);
  }
}

async function postAdminCancelAllProductDrafts(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const acceptHeader = req && req.headers && typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const wantsJson = acceptHeader.includes('application/json');
    const safeReturnTo = getSafeAdminReturnTo(req.body && req.body.returnTo, '/admin/catalogue');

    if (!dbConnected) {
      if (wantsJson) {
        return res.status(503).json({
          ok: false,
          error: 'La base de données n’est pas disponible. Réessayez dans quelques instants.',
        });
      }
      req.session.adminCatalogError = 'La base de données n’est pas disponible. Réessayez dans quelques instants.';
      return res.redirect(safeReturnTo);
    }

    const adminUserId = getAdminUserIdFromRequest(req);
    const activeJobs = await ProductDraftGeneration.find({
      adminUserId: adminUserId || null,
      status: { $in: ['queued', 'processing'] },
    })
      .select('_id')
      .lean();

    if (!activeJobs.length) {
      if (wantsJson) {
        return res.status(409).json({
          ok: false,
          error: 'Aucune génération IA active à arrêter.',
        });
      }
      req.session.adminCatalogError = 'Aucune génération IA active à arrêter.';
      return res.redirect(safeReturnTo);
    }

    const activeJobIds = activeJobs.map((job) => String(job._id));
    await ProductDraftGeneration.updateMany(
      {
        _id: { $in: activeJobIds },
        status: { $in: ['queued', 'processing'] },
      },
      {
        $set: {
          status: 'canceled',
          errorMessage: 'Génération IA arrêtée à la demande.',
          completedAt: new Date(),
        },
      }
    );

    for (const jobId of activeJobIds) {
      const activeController = activeProductDraftAbortControllers.get(jobId);
      if (activeController) {
        activeController.abort();
      }
    }

    const successMessage = `${activeJobIds.length} génération${activeJobIds.length > 1 ? 's' : ''} IA arrêtée${activeJobIds.length > 1 ? 's' : ''}.`;

    if (wantsJson) {
      return res.json({
        ok: true,
        canceledCount: activeJobIds.length,
        status: 'canceled',
        message: successMessage,
      });
    }

    req.session.adminCatalogSuccess = successMessage;
    return res.redirect(safeReturnTo);
  } catch (err) {
    return next(err);
  }
}

function writeAdminCredentialsFile({ salt, hash } = {}) {
  if (!salt || !hash) return false;
  try {
    fs.writeFileSync(
      ADMIN_CREDENTIALS_FILE,
      JSON.stringify({ password: { salt, hash }, updatedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
    return true;
  } catch (err) {
    return false;
  }
}

function hashPassword(password, salt) {
  const inputPassword = typeof password === 'string' ? password : '';
  const inputSalt = typeof salt === 'string' ? salt : '';
  if (!inputPassword || !inputSalt) return '';

  try {
    return crypto.scryptSync(inputPassword, inputSalt, 64).toString('hex');
  } catch (err) {
    return '';
  }
}

function verifyPassword({ password, salt, hash } = {}) {
  const computed = hashPassword(password, salt);
  if (!computed || !hash) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(hash, 'hex'));
  } catch (err) {
    return false;
  }
}

async function postAdminMarkOrderConsigneReceived(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId } = req.params;

    if (!dbConnected) return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.redirect('/admin/commandes');

    const existing = await Order.findById(orderId)
      .select('_id number userId consigne status notifications orderType returnStatus')
      .lean();
    if (!existing) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    const lines = existing && existing.consigne && Array.isArray(existing.consigne.lines)
      ? existing.consigne.lines
      : [];

    /* Aligne le statut de retour (liste « Consignes en attente », pastille du menu,
       frise, filtres « en retard ») : avant, seul consigne.lines était coché et la
       commande restait « en retard » partout. Voir services/retourConsigne.js. */
    const { RETOUR_PAS_REVENU } = require('../services/retourConsigne');
    const TYPES_ECHANGE = ['exchange', 'exchange_cloning'];
    const retourEligible = RETOUR_PAS_REVENU.includes(existing.returnStatus) && TYPES_ECHANGE.includes(existing.orderType);
    const par = req.session && req.session.admin && req.session.admin.email ? String(req.session.admin.email) : 'admin';
    const majRetourRecu = (date) => ({
      set: { returnStatus: 'received', 'returnDates.returnReceivedAt': date },
      push: { statusHistory: { status: existing.status, returnStatus: 'received', changedAt: date, changedBy: par, note: 'Ancienne pièce reçue' } },
    });

    if (!lines.length) {
      /* Anciennes commandes en échange sans ligne de consigne (« non encaissée ») :
         elles ne pouvaient JAMAIS sortir de la liste des consignes en attente. */
      const maj = majRetourRecu(new Date());
      const resultat = retourEligible
        ? await Order.updateOne(
          { _id: orderId, orderType: { $in: TYPES_ECHANGE }, returnStatus: { $in: RETOUR_PAS_REVENU } },
          { $set: maj.set, $push: maj.push }
        )
        : null;
      if (resultat && resultat.modifiedCount === 1) {
        req.session.adminOrderSuccess = 'Ancienne pièce marquée comme reçue.';
        if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Ancienne pièce marquée comme reçue.', data: { orderId } });
        return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
      }
      req.session.adminOrderError = 'Aucune consigne à marquer comme reçue.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: 'Aucune consigne à marquer comme reçue.' });
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const now = new Date();
    const updatedLines = lines.map((l) => {
      if (!l) return l;
      if (l.receivedAt) return l;

      const delayDays = Number.isFinite(l.delayDays) ? Math.max(0, Math.floor(l.delayDays)) : 30;
      const startAt = l.startAt ? new Date(l.startAt) : now;
      const dueAt = l.dueAt ? new Date(l.dueAt) : (() => {
        const d = new Date(startAt);
        d.setDate(d.getDate() + delayDays);
        return d;
      })();

      /* Spread pour PRÉSERVER les champs d'encaissement (charged,
       * chargedCents, refundedAt, refundedCents) ajoutés pour la consigne
       * encaissée à la commande — sinon ils seraient effacés. */
      return {
        ...l,
        delayDays,
        startAt,
        dueAt,
        receivedAt: now,
      };
    });

    /* $set ciblé sur consigne.lines uniquement : ne PAS écraser le reste de
     * l'objet consigne (chargedTotalCents, refundedTotalCents, refundedAt…).
     * Lignes ET statut de retour dans la MÊME écriture (pas d'état à moitié fait). */
    const majRetour = retourEligible ? majRetourRecu(now) : null;
    await Order.updateOne(
      { _id: orderId },
      majRetour
        ? { $set: { 'consigne.lines': updatedLines, ...majRetour.set }, $push: majRetour.push }
        : { $set: { 'consigne.lines': updatedLines } }
    );

    try {
      const refreshed = await Order.findById(orderId)
        .select('_id number userId consigne notifications')
        .lean();

      const alreadySent = refreshed
        && refreshed.notifications
        && refreshed.notifications.consigneReceivedSentAt;

      const linesAfter = refreshed && refreshed.consigne && Array.isArray(refreshed.consigne.lines)
        ? refreshed.consigne.lines
        : [];
      const allReceived = linesAfter.length > 0 && linesAfter.every((l) => l && l.receivedAt);

      if (!alreadySent && allReceived) {
        const user = refreshed && refreshed.userId
          ? await User.findById(refreshed.userId).select('_id email firstName').lean()
          : null;

        if (user && user.email) {
          const sent = await emailService.sendConsigneReceivedEmail({ order: refreshed, user });
          emailService.logEmailSent({ orderId: refreshed._id, emailType: 'consigne_received', recipientEmail: user.email, result: sent });
          smsService.sendConsigneReceivedSms({ order: refreshed, user }).catch(() => {});
          if (sent && sent.ok) {
            await Order.updateOne(
              {
                _id: refreshed._id,
                $or: [
                  { 'notifications.consigneReceivedSentAt': { $exists: false } },
                  { 'notifications.consigneReceivedSentAt': null },
                ],
              },
              { $set: { 'notifications.consigneReceivedSentAt': new Date() } }
            );
          }
        }
      }
    } catch (err) {
      console.error('Erreur email consigne reçue (admin) :', err && err.message ? err.message : err);
    }

    req.session.adminOrderSuccess = 'Consigne marquée comme reçue.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Consigne marquée comme reçue.', data: { orderId } });
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

async function getAdminGenerateProductDraftStatus(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      return res.status(503).json({
        ok: false,
        error: 'La base de données n’est pas disponible. Réessayez dans quelques instants.',
      });
    }

    const jobId = getTrimmedString(req.params && req.params.jobId);
    if (!jobId || !mongoose.Types.ObjectId.isValid(jobId)) {
      return res.status(400).json({
        ok: false,
        error: 'Identifiant de génération invalide.',
      });
    }

    const adminUserId = getAdminUserIdFromRequest(req);
    const filter = { _id: jobId };
    if (adminUserId) filter.adminUserId = adminUserId;

    const job = await ProductDraftGeneration.findOne(filter).lean();
    if (!job) {
      return res.status(404).json({
        ok: false,
        error: 'Demande de génération introuvable.',
      });
    }

    return res.json({
      ok: true,
      jobId: String(job._id),
      status: job.status,
      model: job.model || '',
      profile: getTrimmedString(job && job.requestPayload && job.requestPayload.profile),
      error: job.status === 'failed' || job.status === 'canceled' ? getTrimmedString(job.errorMessage) : '',
      draft: job.status === 'completed' && job.resultDraft
        ? buildGeneratedProductDraftResponse(job.resultDraft)
        : null,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCancelProductDraft(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const acceptHeader = req && req.headers && typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const wantsJson = acceptHeader.includes('application/json');
    const safeReturnTo = getSafeAdminReturnTo(req.body && req.body.returnTo, '/admin/catalogue');

    if (!dbConnected) {
      if (wantsJson) {
        return res.status(503).json({
          ok: false,
          error: 'La base de données n’est pas disponible. Réessayez dans quelques instants.',
        });
      }
      req.session.adminCatalogError = 'La base de données n’est pas disponible. Réessayez dans quelques instants.';
      return res.redirect(safeReturnTo);
    }

    const jobId = getTrimmedString(req.params && req.params.jobId);
    if (!jobId || !mongoose.Types.ObjectId.isValid(jobId)) {
      if (wantsJson) {
        return res.status(400).json({
          ok: false,
          error: 'Identifiant de génération invalide.',
        });
      }
      req.session.adminCatalogError = 'Identifiant de génération invalide.';
      return res.redirect(safeReturnTo);
    }

    const adminUserId = getAdminUserIdFromRequest(req);
    const filter = { _id: jobId };
    if (adminUserId) filter.adminUserId = adminUserId;

    const existingJob = await ProductDraftGeneration.findOne(filter)
      .select('_id status')
      .lean();

    if (!existingJob) {
      if (wantsJson) {
        return res.status(404).json({
          ok: false,
          error: 'Demande de génération introuvable.',
        });
      }
      req.session.adminCatalogError = 'Demande de génération introuvable.';
      return res.redirect(safeReturnTo);
    }

    if (existingJob.status !== 'queued' && existingJob.status !== 'processing') {
      const errorMessage = existingJob.status === 'canceled'
        ? 'Cette génération IA est déjà arrêtée.'
        : 'Cette génération IA est déjà terminée et ne peut plus être arrêtée.';
      if (wantsJson) {
        return res.status(409).json({
          ok: false,
          error: errorMessage,
          status: existingJob.status,
        });
      }
      req.session.adminCatalogError = errorMessage;
      return res.redirect(safeReturnTo);
    }

    const canceledMessage = existingJob.status === 'processing'
      ? 'Génération IA arrêtée à la demande.'
      : 'Génération IA retirée de la file d’attente.';

    const updatedJob = await ProductDraftGeneration.findOneAndUpdate(
      {
        _id: existingJob._id,
        status: { $in: ['queued', 'processing'] },
      },
      {
        $set: {
          status: 'canceled',
          errorMessage: canceledMessage,
          completedAt: new Date(),
        },
      },
      {
        new: true,
      }
    ).lean();

    if (!updatedJob) {
      if (wantsJson) {
        return res.status(409).json({
          ok: false,
          error: 'La génération IA ne peut plus être arrêtée car son état a changé entre-temps.',
        });
      }
      req.session.adminCatalogError = 'La génération IA ne peut plus être arrêtée car son état a changé entre-temps.';
      return res.redirect(safeReturnTo);
    }

    const activeController = activeProductDraftAbortControllers.get(String(existingJob._id));
    if (activeController) {
      activeController.abort();
    }

    if (wantsJson) {
      return res.json({
        ok: true,
        jobId: String(updatedJob._id),
        status: 'canceled',
        message: canceledMessage,
      });
    }

    req.session.adminCatalogSuccess = canceledMessage;
    return res.redirect(safeReturnTo);
  } catch (err) {
    return next(err);
  }
}

async function getAdminSiteSettingsPage(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;
  const fallback = siteSettings.buildEnvFallback();

  if (!dbConnected) {
    return res.status(503).render('admin/site-settings', {
      title: 'Admin - Site',
      dbConnected,
      form: fallback,
      successMessage: null,
      errorMessage: "La base de données n'est pas disponible.",
    });
  }

  const successMessage = req.session.adminSiteSettingsSuccess || null;
  const errorMessage = req.session.adminSiteSettingsError || null;
  delete req.session.adminSiteSettingsSuccess;
  delete req.session.adminSiteSettingsError;

  const merged = await siteSettings.getSiteSettingsMergedWithFallback({ bypassCache: true });

  return res.render('admin/site-settings', {
    title: 'Admin - Site',
    dbConnected,
    form: merged,
    successMessage,
    errorMessage,
  });
}

async function postAdminSiteSettings(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminSiteSettingsError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres/site');
    }

    await siteSettings.updateSiteSettingsFromForm(req.body);
    req.session.adminSiteSettingsSuccess = 'Paramètres du site enregistrés.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Paramètres du site enregistrés.' });
    return res.redirect('/admin/parametres/site');
  } catch (err) {
    return next(err);
  }
}

// ───────────────────────────── Hero (slides accueil) ─────────────────────────

async function getAdminHeroSettingsPage(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;

  if (!dbConnected) {
    return res.status(503).render('admin/hero-settings', {
      title: 'Admin - Hero',
      dbConnected,
      slides: [],
      successMessage: null,
      errorMessage: "La base de données n'est pas disponible.",
    });
  }

  const successMessage = req.session.adminHeroSettingsSuccess || null;
  const errorMessage = req.session.adminHeroSettingsError || null;
  delete req.session.adminHeroSettingsSuccess;
  delete req.session.adminHeroSettingsError;

  const slides = await siteSettings.getHeroSlidesForAdmin();

  return res.render('admin/hero-settings', {
    title: 'Admin - Hero',
    dbConnected,
    slides,
    successMessage,
    errorMessage,
  });
}

async function postAdminHeroSettings(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminHeroSettingsError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres/hero');
    }

    // Le formulaire envoie slides[N][field] — on rebuild le tableau dans l'ordre N
    const body = req.body || {};
    const slidesIn = Array.isArray(body.slides) ? body.slides : [];

    await siteSettings.updateHeroSlides(slidesIn);
    req.session.adminHeroSettingsSuccess = 'Slides du hero enregistrées.';
    return res.redirect('/admin/parametres/hero');
  } catch (err) {
    console.error('[admin/hero] postAdminHeroSettings:', err && err.message ? err.message : err);
    req.session.adminHeroSettingsError = "Impossible d'enregistrer les slides : " + (err && err.message ? err.message : 'erreur inconnue');
    return res.redirect('/admin/parametres/hero');
  }
}

// ───────────────────────────── Produits vedette (home) ──────────────────────

async function getAdminFeaturedProductsPage(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;

  if (!dbConnected) {
    return res.status(503).render('admin/featured-products-settings', {
      title: 'Admin - Produits vedette',
      dbConnected,
      slots: [],
      productOptions: [],
      limit: siteSettings.FEATURED_PRODUCTS_LIMIT,
      successMessage: null,
      errorMessage: "La base de données n'est pas disponible.",
    });
  }

  const successMessage = req.session.adminFeaturedProductsSuccess || null;
  const errorMessage = req.session.adminFeaturedProductsError || null;
  delete req.session.adminFeaturedProductsSuccess;
  delete req.session.adminFeaturedProductsError;

  const { slots, productOptions, limit } = await siteSettings.getFeaturedProductsForAdmin();

  return res.render('admin/featured-products-settings', {
    title: 'Admin - Produits vedette',
    dbConnected,
    slots,
    productOptions,
    limit,
    successMessage,
    errorMessage,
  });
}

async function postAdminFeaturedProducts(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminFeaturedProductsError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres/produits-vedette');
    }

    const body = req.body || {};
    const raw = body.productIds;
    const ids = Array.isArray(raw) ? raw : raw ? [raw] : [];

    await siteSettings.updateFeaturedProductIds(ids);
    req.session.adminFeaturedProductsSuccess = 'Produits vedette enregistrés.';
    return res.redirect('/admin/parametres/produits-vedette');
  } catch (err) {
    console.error('[admin/featured-products] post:', err && err.message ? err.message : err);
    req.session.adminFeaturedProductsError =
      "Impossible d'enregistrer : " + (err && err.message ? err.message : 'erreur inconnue');
    return res.redirect('/admin/parametres/produits-vedette');
  }
}

async function postAdminHeroUploadImage(req, res) {
  try {
    if (req.uploadError) {
      return res.status(400).json({ ok: false, error: req.uploadError });
    }
    if (!req.file || !req.file.buffer || !req.file.buffer.length) {
      return res.status(400).json({ ok: false, error: 'Aucune image reçue.' });
    }

    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      return res.status(503).json({ ok: false, error: "La base de données n'est pas disponible." });
    }

    const saved = await mediaStorage.saveMulterFile(req.file, {
      fallbackPrefix: 'hero',
      metadata: { kind: 'hero-slide', uploadedAt: new Date() },
    });

    return res.json({ ok: true, url: saved.url, filename: saved.filename });
  } catch (err) {
    console.error('[admin/hero/upload] erreur:', err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: err && err.message ? err.message : 'Erreur lors de l\'upload' });
  }
}

function cleanupUploadedFiles() {}

/* Efface du stockage les photos qu'aucune autre fiche n'utilise.
   Plusieurs fiches peuvent partager le même fichier : « Dupliquer » copie
   les adresses des photos, et l'import JSON réutilise une photo déjà
   téléchargée depuis la même adresse (services/importImages.js). Effacer
   sans regarder cassait la photo des autres fiches.
   `fichesIgnorees` : la fiche modifiée, ou les fiches en cours de suppression. */
async function effacerPhotosSansAutreFiche(urls, fichesIgnorees = []) {
  const aEffacer = [...new Set((Array.isArray(urls) ? urls : []).filter((u) => typeof u === 'string' && u))];
  if (!aEffacer.length) return;
  const ignorees = (Array.isArray(fichesIgnorees) ? fichesIgnorees : [])
    .map(String)
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const autres = await Product.find({
    ...(ignorees.length ? { _id: { $nin: ignorees } } : {}),
    $or: [{ imageUrl: { $in: aEffacer } }, { galleryUrls: { $in: aEffacer } }],
  }).select('imageUrl galleryUrls').lean();
  const encoreUtilisees = new Set();
  for (const p of autres) {
    if (p.imageUrl) encoreUtilisees.add(p.imageUrl);
    for (const u of (Array.isArray(p.galleryUrls) ? p.galleryUrls : [])) encoreUtilisees.add(u);
  }
  for (const url of aEffacer) {
    if (!encoreUtilisees.has(url)) await mediaStorage.deleteFromUrl(url);
  }
}

function getAdminCredentials() {
  const email = normalizeEmail(normalizeEnvString(process.env.ADMIN_EMAIL));
  const password = normalizeEnvString(process.env.ADMIN_PASSWORD);
  const override = readAdminCredentialsFile();

  const isProd = process.env.NODE_ENV === 'production';
  const shouldFallback = !email || (!password && !override);
  const isDevFallback = shouldFallback && !isProd;

  if (isDevFallback) {
    return {
      email: 'admin@carpartsfrance.fr',
      password: 'admin12345',
      isDevFallback: true,
    };
  }

  return {
    email,
    password,
    passwordHash: override ? override.hash : '',
    passwordSalt: override ? override.salt : '',
    usesOverride: Boolean(override),
    isDevFallback: false,
  };
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

async function ensureAdminUserStoreReady() {
  const dbConnected = mongoose.connection.readyState === 1;
  if (!dbConnected) return null;

  const legacyCreds = getAdminCredentials();
  const owner = await adminUsers.ensurePrimaryAdminUser({
    legacyEmail: legacyCreds.email,
    legacyPassword: legacyCreds.usesOverride ? '' : legacyCreds.password,
    legacyPasswordHash: legacyCreds.usesOverride ? legacyCreds.passwordHash : '',
    legacyPasswordSalt: legacyCreds.usesOverride ? legacyCreds.passwordSalt : '',
  });

  /* Crée un compte employé de test en développement uniquement */
  if (process.env.NODE_ENV !== 'production') {
    const testEmployeEmail = 'employe@test.fr';
    const existing = await AdminUser.findOne({ email: testEmployeEmail });
    if (!existing) {
      try {
        await adminUsers.createStaffAdminUser({
          firstName: 'Employé',
          lastName: 'Test',
          email: testEmployeEmail,
          password: 'employe12345',
          createdByAdminUserId: owner ? owner._id : null,
        });
      } catch (e) {
        /* Ignore duplicate key errors silently */
      }
    }
  }

  return owner;
}

function getCurrentAdminSession(req) {
  return req && req.session && req.session.admin && typeof req.session.admin === 'object'
    ? req.session.admin
    : null;
}

function canManageAdminUsers(req) {
  const currentAdmin = getCurrentAdminSession(req);
  return Boolean(currentAdmin && currentAdmin.role === 'owner');
}

function getAdminRoleLabel(role) {
  return getRoleLabel(role);
}

function renderAdminLoginPage(res, { status = 200, dbConnected, errorMessage, successMessage, email, returnTo, legacyCreds } = {}) {
  const safeCreds = legacyCreds || getAdminCredentials();
  const showDevFallback = !dbConnected && safeCreds.isDevFallback;
  // Strict : on n'affiche les comptes de test QUE si NODE_ENV === 'development'.
  // Toute autre valeur (production, staging, undefined) → bloc masqué.
  const isDevMode = process.env.NODE_ENV === 'development';
  return res.status(status).render('admin/login', {
    title: 'Admin - Connexion',
    dbConnected,
    errorMessage: errorMessage || null,
    successMessage: successMessage || null,
    email: email || '',
    returnTo: returnTo || '/admin',
    isDevFallback: showDevFallback,
    devFallbackEmail: showDevFallback ? safeCreds.email : '',
    devFallbackPassword: showDevFallback ? safeCreds.password : '',
    isDevMode,
  });
}

function splitCategoryName(value) {
  if (typeof value !== 'string') return { main: '', sub: '' };

  const parts = value
    .split('>')
    .map((p) => String(p || '').trim())
    .filter(Boolean);

  const main = parts[0] || '';
  const sub = parts.length > 1 ? parts.slice(1).join(' > ').trim() : '';

  return { main, sub };
}

function composeCategoryName(mainName, subName) {
  const main = typeof mainName === 'string' ? mainName.trim() : '';
  const sub = typeof subName === 'string' ? subName.trim() : '';
  if (!main) return '';
  if (!sub) return main;
  return `${main} > ${sub}`;
}

async function getAdminCategoriesPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const pageRaw = typeof req.query.page === 'string' ? req.query.page.trim() : '';
    const page = Math.max(1, Number.parseInt(pageRaw || '1', 10) || 1);
    const perPage = 10;

    if (!dbConnected) {
      return res.render('admin/categories', {
        title: 'Admin - Catégories',
        dbConnected,
        errorMessage: "La base de données n'est pas disponible.",
        categories: [],
        categoryGroups: [],
        mainCategoryOptions: [],
        shippingClassOptions: [],
        filters: { q },
        pagination: {
          page: 1,
          perPage,
          totalItems: 0,
          totalPages: 1,
          hasPrev: false,
          hasNext: false,
        },
      });
    }

    const errorMessage = req.session.adminCategoryError || null;
    delete req.session.adminCategoryError;

    const categoryDocs = await Category.find({})
      .sort({ sortOrder: 1, name: 1 })
      .lean();

    const shippingClassDocs = await ShippingClass.find({})
      .sort({ sortOrder: 1, name: 1 })
      .select('_id name domicilePriceCents')
      .lean();

    const shippingClassOptions = shippingClassDocs.map((c) => ({
      id: String(c._id),
      name: typeof c.name === 'string' ? c.name.trim() : '',
      domicilePrice: formatEuro(Number.isFinite(c.domicilePriceCents) ? c.domicilePriceCents : 0),
    }));

    const productCategoryCounts = await Product.aggregate([
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);

    const countByCategoryName = new Map();
    for (const row of productCategoryCounts) {
      const key = typeof row._id === 'string' ? row._id.trim() : '';
      if (!key) continue;
      const count = Number.isFinite(row.count) ? row.count : 0;
      countByCategoryName.set(key, count);
    }

    const categories = categoryDocs.map((c) => {
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      const usedCountExact = name ? (countByCategoryName.get(name) || 0) : 0;
      const parts = splitCategoryName(name);

      return {
        id: String(c._id),
        name: c.name,
        mainName: parts.main,
        subName: parts.sub,
        isSub: !!parts.sub,
        slug: c.slug,
        isActive: c.isActive !== false,
        isHomeFeatured: c.isHomeFeatured === true,
        showInMenu: c.showInMenu === true,
        menuIcon: typeof c.menuIcon === 'string' ? c.menuIcon : '',
        sortOrder: Number.isFinite(c.sortOrder) ? c.sortOrder : 0,
        shippingClassId: c.shippingClassId ? String(c.shippingClassId) : '',
        seoText: typeof c.seoText === 'string' ? c.seoText : '',
        createdAt: formatDateTimeFR(c.createdAt),
        usedCountExact,
      };
    });

    const groupMap = new Map();
    for (const c of categories) {
      const main = c.mainName || '';
      if (!main) continue;
      if (!groupMap.has(main)) {
        groupMap.set(main, { main, mainDoc: null, subs: [] });
      }
      const group = groupMap.get(main);
      if (c.isSub) group.subs.push(c);
      else group.mainDoc = c;
    }

    const categoryGroupsAll = Array.from(groupMap.values())
      .map((g) => {
        let usedCountTotal = 0;
        for (const [key, value] of countByCategoryName.entries()) {
          if (key === g.main || key.startsWith(`${g.main} >`)) {
            usedCountTotal += value;
          }
        }

        const subs = g.subs
          .slice()
          .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name, 'fr'))
          .map((s) => ({
            ...s,
            canDelete: (s.usedCountExact || 0) === 0,
          }));

        const mainDoc = g.mainDoc
          ? {
              ...g.mainDoc,
              usedCountTotal,
              canDelete: usedCountTotal === 0 && subs.length === 0,
            }
          : {
              id: '',
              name: g.main,
              mainName: g.main,
              subName: '',
              isSub: false,
              slug: '',
              isActive: true,
              isHomeFeatured: false,
              sortOrder: 0,
              shippingClassId: '',
              createdAt: '—',
              usedCountExact: 0,
              usedCountTotal,
              canDelete: usedCountTotal === 0 && subs.length === 0,
            };

        return {
          main: g.main,
          usedCountTotal,
          mainDoc,
          subs,
        };
      })
      .sort((a, b) => {
        const aOrder = a.mainDoc && Number.isFinite(a.mainDoc.sortOrder) ? a.mainDoc.sortOrder : 0;
        const bOrder = b.mainDoc && Number.isFinite(b.mainDoc.sortOrder) ? b.mainDoc.sortOrder : 0;
        return (aOrder - bOrder) || a.main.localeCompare(b.main, 'fr');
      });

    const mainCategoryOptions = categoryGroupsAll.map((g) => g.main);

    const filteredGroups = (() => {
      if (!q) return categoryGroupsAll;
      const rx = new RegExp(escapeRegExp(q), 'i');

      return categoryGroupsAll
        .map((g) => {
          const mainMatch = rx.test(g.main);
          if (mainMatch) return g;

          const subs = (g.subs || []).filter((s) => rx.test(s.subName || '') || rx.test(s.name || ''));
          if (!subs.length) return null;

          const usedCountTotal = subs.reduce((sum, s) => sum + (Number(s.usedCountExact) || 0), 0);
          return { ...g, subs, usedCountTotal };
        })
        .filter(Boolean);
    })();

    const totalItems = filteredGroups.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const currentPage = Math.min(page, totalPages);
    const startIndex = (currentPage - 1) * perPage;
    const paginatedGroups = filteredGroups.slice(startIndex, startIndex + perPage);

    return res.render('admin/categories', {
      title: 'Admin - Catégories',
      dbConnected,
      errorMessage,
      categories,
      categoryGroups: paginatedGroups,
      mainCategoryOptions,
      shippingClassOptions,
      filters: { q },
      pagination: {
        page: currentPage,
        perPage,
        totalItems,
        totalPages,
        hasPrev: currentPage > 1,
        hasNext: currentPage < totalPages,
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCreateCategory(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    const nameFromParts = composeCategoryName(req.body.mainName, req.body.subName);
    const name = nameFromParts || getTrimmedString(req.body.name);
    const sortOrderRaw = typeof req.body.sortOrder === 'string' ? req.body.sortOrder.trim() : '';
    const sortOrderNum = sortOrderRaw ? Number(sortOrderRaw) : 0;
    const sortOrder = Number.isFinite(sortOrderNum) ? Math.floor(sortOrderNum) : 0;

    const shippingClassIdRaw = getTrimmedString(req.body.shippingClassId);
    const shippingClassId = shippingClassIdRaw && mongoose.Types.ObjectId.isValid(shippingClassIdRaw)
      ? new mongoose.Types.ObjectId(shippingClassIdRaw)
      : null;
    const isHomeFeatured = isChecked(req.body && req.body.isHomeFeatured);

    if (!name) {
      req.session.adminCategoryError = 'Merci de renseigner un nom de catégorie.';
      return res.redirect('/admin/categories');
    }

    const slug = slugify(name);
    if (!slug) {
      req.session.adminCategoryError = 'Nom de catégorie invalide.';
      return res.redirect('/admin/categories');
    }

    await Category.create({
      name,
      slug,
      isActive: true,
      isHomeFeatured,
      sortOrder,
      shippingClassId,
    });

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Catégorie créée.' });
    return res.redirect('/admin/categories');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminCategoryError = 'Cette catégorie existe déjà.';
      return res.redirect('/admin/categories');
    }
    return next(err);
  }
}

/* Anciens slugs d'une catégorie après un changement d'adresse : l'ancienne
   adresse s'ajoute (elle redirigera), la nouvelle sort de la liste (une
   catégorie revenue à une ancienne adresse ne se redirige pas vers elle-même). */
function anciensSlugsApres(anciens, ancien, nouveau) {
  const liste = new Set((Array.isArray(anciens) ? anciens : []).filter((a) => a && a !== nouveau));
  if (ancien && ancien !== nouveau) liste.add(ancien);
  return [...liste];
}

async function postAdminUpdateCategory(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { categoryId } = req.params;

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(categoryId)) {
      return res.redirect('/admin/categories');
    }

    const existing = await Category.findById(categoryId).select('_id name slug slugAliases sortOrder shippingClassId isHomeFeatured seoText showInMenu menuIcon').lean();
    if (!existing || typeof existing.name !== 'string' || !existing.name.trim()) {
      return res.redirect('/admin/categories');
    }

    const oldName = existing.name.trim();
    const oldParts = splitCategoryName(oldName);
    const oldIsMain = !!oldParts.main && !oldParts.sub;

    const nextNameFromParts = composeCategoryName(req.body.mainName, req.body.subName);
    const nextNameRaw = nextNameFromParts || getTrimmedString(req.body.name);
    const nextName = typeof nextNameRaw === 'string' ? nextNameRaw.trim() : '';

    const sortOrderRaw = typeof req.body.sortOrder === 'string' ? req.body.sortOrder.trim() : '';
    const sortOrderNum = sortOrderRaw ? Number(sortOrderRaw) : (Number.isFinite(existing.sortOrder) ? existing.sortOrder : 0);
    const sortOrder = Number.isFinite(sortOrderNum) ? Math.floor(sortOrderNum) : 0;

    const shippingClassIdRaw = getTrimmedString(req.body.shippingClassId);
    const shippingClassId = shippingClassIdRaw && mongoose.Types.ObjectId.isValid(shippingClassIdRaw)
      ? new mongoose.Types.ObjectId(shippingClassIdRaw)
      : null;
    const isHomeFeatured = isChecked(req.body && req.body.isHomeFeatured);
    const showInMenu = isChecked(req.body && req.body.showInMenu);
    const menuIcon = (typeof req.body.menuIcon === 'string' ? req.body.menuIcon.trim() : '').replace(/[^a-z0-9_]/gi, '').slice(0, 40);
    /* Champ absent du formulaire : on garde le texte en base (il n'était
       jamais effacé exprès, seulement par oubli du champ). */
    const seoText = typeof req.body.seoText === 'string' ? req.body.seoText.trim() : String(existing.seoText || '');

    if (!nextName) {
      req.session.adminCategoryError = 'Merci de renseigner un nom de catégorie.';
      return res.redirect('/admin/categories');
    }

    const nextSlug = slugify(nextName);
    if (!nextSlug) {
      req.session.adminCategoryError = 'Nom de catégorie invalide.';
      return res.redirect('/admin/categories');
    }

    /* Adresse de la page (/categorie/<slug>). Elle ne change que si le nom
       change, ou si elle est saisie dans le formulaire. Avant le 11/11/2026,
       chaque enregistrement la recalculait depuis le nom : une catégorie à
       l'adresse choisie (« mecatroniques » pour « Mécatroniques &
       calculateurs ») en changeait dès qu'on modifiait son ordre. */
    const slugSaisi = typeof req.body.slug === 'string' ? slugify(req.body.slug) : '';
    const slugActuel = getTrimmedString(existing.slug);
    const slugVoulu = slugSaisi || (nextName !== oldName ? nextSlug : (slugActuel || nextSlug));
    if (slugVoulu !== slugActuel) {
      const prise = await Category.findOne({ slug: slugVoulu, _id: { $ne: existing._id } }).select('_id').lean();
      if (prise) {
        req.session.adminCategoryError = `L'adresse « /categorie/${slugVoulu} » est déjà celle d'une autre catégorie.`;
        return res.redirect('/admin/categories');
      }
    }

    const nextParts = splitCategoryName(nextName);
    const nextIsMain = !!nextParts.main && !nextParts.sub;
    const nextIsSub = !!nextParts.main && !!nextParts.sub;

    if (oldIsMain && nextIsSub) {
      const childRx = new RegExp(`^${escapeRegExp(oldParts.main)}\\s*>`);
      const childrenCount = await Category.countDocuments({ name: { $regex: childRx } });
      if (childrenCount > 0) {
        req.session.adminCategoryError = 'Impossible : cette catégorie principale possède des sous-catégories. Supprime ou déplace d’abord les sous-catégories.';
        return res.redirect('/admin/categories');
      }
    }

    const mainRenamed = oldIsMain && nextIsMain && oldParts.main !== nextParts.main;

    if (mainRenamed) {
      const oldMain = oldParts.main;
      const newMain = nextParts.main;

      const catRx = new RegExp(`^${escapeRegExp(oldMain)}(\\s*>|$)`);
      const affectedCats = await Category.find({ name: { $regex: catRx } }).select('_id name slug slugAliases sortOrder isHomeFeatured').lean();

      for (const cat of affectedCats) {
        const current = typeof cat.name === 'string' ? cat.name.trim() : '';
        if (!current) continue;

        let updatedName = '';
        if (current === oldMain) {
          updatedName = newMain;
        } else {
          updatedName = current.replace(new RegExp(`^${escapeRegExp(oldMain)}\\s*>\\s*`), `${newMain} > `);
        }

        const updatedSlug = String(cat._id) === String(existing._id) ? slugVoulu : slugify(updatedName);
        if (!updatedSlug) continue;

        const updatedSortOrder = String(cat._id) === String(existing._id)
          ? sortOrder
          : (Number.isFinite(cat.sortOrder) ? cat.sortOrder : 0);

        await Category.findByIdAndUpdate(cat._id, {
          $set: {
            name: updatedName,
            slug: updatedSlug,
            /* L'ancienne adresse redirige vers la nouvelle (audit SEO 11/11/2026). */
            slugAliases: anciensSlugsApres(cat.slugAliases, cat.slug, updatedSlug),
            sortOrder: updatedSortOrder,
            ...(String(cat._id) === String(existing._id) ? { shippingClassId, isHomeFeatured, seoText, showInMenu, menuIcon } : {}),
          },
        });
      }

      const prodRx = new RegExp(`^${escapeRegExp(oldMain)}(\\s*>|$)`);
      const products = await Product.find({ category: { $regex: prodRx } }).select('_id category').lean();
      for (const p of products) {
        const current = typeof p.category === 'string' ? p.category.trim() : '';
        if (!current) continue;

        let updated = '';
        if (current === oldMain) {
          updated = newMain;
        } else {
          updated = current.replace(new RegExp(`^${escapeRegExp(oldMain)}\\s*>\\s*`), `${newMain} > `);
        }

        if (updated && updated !== current) {
          await Product.updateOne({ _id: p._id }, { $set: { category: updated } });
        }
      }
    } else {
      if (
        nextName !== oldName ||
        slugVoulu !== slugActuel ||
        sortOrder !== (Number.isFinite(existing.sortOrder) ? existing.sortOrder : 0) ||
        String(existing.shippingClassId || '') !== String(shippingClassId || '') ||
        (existing.isHomeFeatured === true) !== isHomeFeatured ||
        (existing.showInMenu === true) !== showInMenu ||
        String(existing.menuIcon || '') !== menuIcon ||
        /* Le texte SEO seul ne s'enregistrait pas : aucune des conditions
           ci-dessus ne le regardait (audit SEO du 11/11/2026). */
        String(existing.seoText || '') !== seoText
      ) {
        await Category.findByIdAndUpdate(categoryId, {
          $set: {
            name: nextName,
            slug: slugVoulu,
            /* L'ancienne adresse redirige vers la nouvelle (audit SEO 11/11/2026). */
            slugAliases: anciensSlugsApres(existing.slugAliases, slugActuel, slugVoulu),
            sortOrder, shippingClassId, isHomeFeatured, seoText, showInMenu, menuIcon,
          },
        });
      }

      if (nextName !== oldName) {
        await Product.updateMany({ category: oldName }, { $set: { category: nextName } });
      }
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Catégorie mise à jour.' });
    return res.redirect('/admin/categories');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminCategoryError = 'Cette catégorie existe déjà.';
      return res.redirect('/admin/categories');
    }
    return next(err);
  }
}

/* Page de nettoyage : liste TOUTES les valeurs de `category` des produits (y compris
   les variantes en texte libre héritées d'imports) + leur nb de produits, en signalant
   celles qui ne correspondent pas à une catégorie propre. Permet de fusionner. */
async function getAdminCategoryCleanupPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    let rows = [];
    let cleanNames = [];
    if (dbConnected) {
      const agg = await Product.aggregate([
        { $group: { _id: '$category', total: { $sum: 1 }, published: { $sum: { $cond: ['$isPublished', 1, 0] } } } },
        { $sort: { total: -1 } },
      ]);
      const cats = await Category.find({}).select('name isActive').lean();
      const cleanSet = new Set(cats.map((c) => String(c.name || '').trim()).filter(Boolean));
      cleanNames = cats.filter((c) => c.isActive !== false).map((c) => String(c.name || '').trim()).filter(Boolean).sort((a, b) => a.localeCompare(b, 'fr'));
      rows = (agg || []).map((a) => {
        const value = a._id == null ? '' : String(a._id).trim();
        return { value, total: a.total || 0, published: a.published || 0, isClean: value !== '' && cleanSet.has(value) };
      }).filter((r) => r.value !== '');
    }
    const errorMessage = req.session.adminCategoryError || null;
    const successMessage = req.session.adminCategorySuccess || null;
    delete req.session.adminCategoryError;
    delete req.session.adminCategorySuccess;
    return res.render('admin/categories-cleanup', {
      dbConnected,
      rows,
      cleanNames,
      cleanCount: rows.filter((r) => r.isClean).length,
      messyCount: rows.filter((r) => !r.isClean).length,
      errorMessage,
      successMessage,
    });
  } catch (err) {
    return next(err);
  }
}

/* Fusionne plusieurs valeurs de catégorie (sources) dans une catégorie cible :
   réaffecte tous les produits concernés, crée la cible si besoin, supprime les
   docs Category orphelins fusionnés. */
async function postAdminCategoryMerge(req, res, next) {
  try {
    if (mongoose.connection.readyState !== 1) return res.redirect('/admin/categories/nettoyage');
    let sources = req.body && req.body.sources;
    if (typeof sources === 'string') sources = [sources];
    sources = Array.isArray(sources) ? sources.map((s) => String(s || '').trim()).filter(Boolean) : [];
    const targetSelect = getTrimmedString(req.body && req.body.target);
    const targetNew = getTrimmedString(req.body && req.body.targetNew);
    const target = targetNew || targetSelect;

    if (!target || !sources.length) {
      req.session.adminCategoryError = 'Sélectionne au moins une catégorie à fusionner et une catégorie cible.';
      return res.redirect('/admin/categories/nettoyage');
    }

    const toMove = sources.filter((s) => s !== target);
    const result = toMove.length
      ? await Product.updateMany({ category: { $in: toMove } }, { $set: { category: target } })
      : { modifiedCount: 0 };

    // S'assure que la catégorie cible existe dans la liste propre.
    const targetSlug = slugify(target);
    const existingTarget = await Category.findOne({ name: target }).select('_id').lean();
    if (!existingTarget && targetSlug) {
      try { await Category.create({ name: target, slug: targetSlug, isActive: true }); } catch (e) { /* slug/nom déjà pris : ignore */ }
    }
    // Supprime les catégories fusionnées (orphelines ou en doublon) sauf la cible.
    if (toMove.length) {
      await Category.deleteMany({ name: { $in: toMove } });
    }

    req.session.adminCategorySuccess = `${result.modifiedCount || 0} produit(s) reclassé(s) dans « ${target} »` + (toMove.length ? ` · ${toMove.length} catégorie(s) fusionnée(s).` : '.');
    return res.redirect('/admin/categories/nettoyage');
  } catch (err) {
    return next(err);
  }
}

async function postAdminToggleCategory(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { categoryId } = req.params;

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(categoryId)) {
      return res.redirect('/admin/categories');
    }

    const existing = await Category.findById(categoryId).select('_id name isActive').lean();
    if (!existing) {
      return res.redirect('/admin/categories');
    }

    const nextIsActive = existing.isActive === false;

    const name = typeof existing.name === 'string' ? existing.name.trim() : '';
    const parts = splitCategoryName(name);
    const isMain = !!parts.main && !parts.sub;

    await Category.findByIdAndUpdate(categoryId, {
      $set: { isActive: nextIsActive },
    });

    if (isMain && parts.main) {
      const childRx = new RegExp(`^${escapeRegExp(parts.main)}\\s*>`);
      await Category.updateMany({ name: { $regex: childRx } }, { $set: { isActive: nextIsActive } });
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Statut modifié.', data: { id: categoryId, isActive: nextIsActive } });
    return res.redirect('/admin/categories');
  } catch (err) {
    return next(err);
  }
}

async function postAdminDeleteCategory(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { categoryId } = req.params;

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(categoryId)) {
      return res.redirect('/admin/categories');
    }

    const existing = await Category.findById(categoryId).select('_id name').lean();
    if (!existing) {
      return res.redirect('/admin/categories');
    }

    const name = typeof existing.name === 'string' ? existing.name.trim() : '';
    const parts = splitCategoryName(name);
    const isMain = !!parts.main && !parts.sub;

    if (isMain && parts.main) {
      const childRx = new RegExp(`^${escapeRegExp(parts.main)}\\s*>`);
      const childrenCount = await Category.countDocuments({ name: { $regex: childRx } });
      if (childrenCount > 0) {
        const msg = 'Impossible de supprimer : cette cat\u00e9gorie principale poss\u00e8de des sous-cat\u00e9gories.';
        if (wantsJsonResponse(req)) return res.status(409).json({ ok: false, error: msg });
        req.session.adminCategoryError = msg;
        return res.redirect('/admin/categories');
      }

      const usedRx = new RegExp(`^${escapeRegExp(parts.main)}(\\s*>|$)`);
      const usedCount = await Product.countDocuments({ category: { $regex: usedRx } });
      if (usedCount > 0) {
        const msg = 'Impossible de supprimer : cette cat\u00e9gorie est utilis\u00e9e par des produits.';
        if (wantsJsonResponse(req)) return res.status(409).json({ ok: false, error: msg });
        req.session.adminCategoryError = msg;
        return res.redirect('/admin/categories');
      }
    } else {
      const usedCount = await Product.countDocuments({ category: existing.name });
      if (usedCount > 0) {
        const msg = 'Impossible de supprimer : cette cat\u00e9gorie est utilis\u00e9e par des produits.';
        if (wantsJsonResponse(req)) return res.status(409).json({ ok: false, error: msg });
        req.session.adminCategoryError = msg;
        return res.redirect('/admin/categories');
      }
    }

    await Category.findByIdAndDelete(categoryId);
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Cat\u00e9gorie supprim\u00e9e.', data: { deletedIds: [categoryId] } });
    return res.redirect('/admin/categories');
  } catch (err) {
    return next(err);
  }
}

async function postAdminBulkDeleteCategories(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    const rawIds = req.body && (req.body.categoryIds || req.body.categoryId || req.body.ids);
    const ids = Array.isArray(rawIds)
      ? rawIds
      : typeof rawIds === 'string'
        ? [rawIds]
        : [];

    const uniqueIds = Array.from(
      new Set(
        ids
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean)
      )
    );

    if (!uniqueIds.length) {
      req.session.adminCategoryError = 'Aucune catégorie sélectionnée.';
      return res.redirect('/admin/categories');
    }

    const validIds = uniqueIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!validIds.length) {
      req.session.adminCategoryError = 'Sélection invalide.';
      return res.redirect('/admin/categories');
    }

    const selectedCats = await Category.find({ _id: { $in: validIds } })
      .select('_id name')
      .lean();

    if (!selectedCats.length) {
      req.session.adminCategoryError = 'Aucune catégorie trouvée.';
      return res.redirect('/admin/categories');
    }

    const selectedById = new Map(selectedCats.map((c) => [String(c._id), c]));
    const selectedIdSet = new Set(Array.from(selectedById.keys()));

    const names = selectedCats
      .map((c) => (typeof c.name === 'string' ? c.name.trim() : ''))
      .filter(Boolean);

    const subNames = [];
    const mains = [];
    const mainSet = new Set();

    for (const name of names) {
      const parts = splitCategoryName(name);
      const isMain = !!parts.main && !parts.sub;
      if (isMain) {
        if (!mainSet.has(parts.main)) {
          mainSet.add(parts.main);
          mains.push(parts.main);
        }
      } else {
        subNames.push(name);
      }
    }

    const usedSubCounts = new Map();
    if (subNames.length) {
      const counts = await Product.aggregate([
        { $match: { category: { $in: subNames } } },
        { $group: { _id: '$category', count: { $sum: 1 } } },
      ]);
      for (const row of counts) {
        const key = typeof row._id === 'string' ? row._id.trim() : '';
        if (!key) continue;
        usedSubCounts.set(key, Number.isFinite(row.count) ? row.count : 0);
      }
    }

    const mainChildrenByMain = new Map();
    for (const main of mains) {
      const childRx = new RegExp(`^${escapeRegExp(main)}\\s*>`);
      const children = await Category.find({ name: { $regex: childRx } })
        .select('_id')
        .lean();
      mainChildrenByMain.set(
        main,
        children.map((c) => String(c._id))
      );
    }

    const deletableIds = [];
    const blocked = [];

    for (const cat of selectedCats) {
      const id = String(cat._id);
      const name = typeof cat.name === 'string' ? cat.name.trim() : '';
      const parts = splitCategoryName(name);
      const isMain = !!parts.main && !parts.sub;

      if (!name) {
        blocked.push('Catégorie invalide');
        continue;
      }

      if (isMain && parts.main) {
        const childrenIds = mainChildrenByMain.get(parts.main) || [];
        const missingChildren = childrenIds.filter((childId) => !selectedIdSet.has(childId));

        if (missingChildren.length) {
          blocked.push(`${parts.main} (possède des sous-catégories)`);
          continue;
        }

        const usedRx = new RegExp(`^${escapeRegExp(parts.main)}(\\s*>|$)`);
        const usedCount = await Product.countDocuments({ category: { $regex: usedRx } });
        if (usedCount > 0) {
          blocked.push(`${parts.main} (utilisée par des produits)`);
          continue;
        }

        deletableIds.push(id);
      } else {
        const usedCount = usedSubCounts.get(name) || 0;
        if (usedCount > 0) {
          blocked.push(`${name} (utilisée par des produits)`);
          continue;
        }

        deletableIds.push(id);
      }
    }

    if (!deletableIds.length) {
      const errMsg = blocked.length
        ? `Aucune suppression possible. Bloqué : ${blocked.slice(0, 5).join(', ')}${blocked.length > 5 ? '…' : ''}`
        : 'Aucune suppression possible.';
      if (wantsJsonResponse(req)) return res.status(409).json({ ok: false, error: errMsg });
      req.session.adminCategoryError = errMsg;
      return res.redirect('/admin/categories');
    }

    await Category.deleteMany({ _id: { $in: deletableIds } });

    if (blocked.length) {
      req.session.adminCategoryError = `Suppression partielle : ${deletableIds.length} supprimée(s). Bloqué : ${blocked.slice(0, 5).join(', ')}${blocked.length > 5 ? '…' : ''}`;
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: deletableIds.length + ' catégorie(s) supprimée(s).', data: { deletedIds: deletableIds, blockedCount: blocked.length } });
    return res.redirect('/admin/categories');
  } catch (err) {
    return next(err);
  }
}

function getSafeReturnTo(value) {
  if (typeof value !== 'string') return null;
  if (value.startsWith('//')) return null;
  /* On accepte aussi les retours vers l'espace comptable pour que le rôle
   * comptable, qui partage la même page de login, puisse être renvoyé sur
   * son namespace après authentification. */
  if (!value.startsWith('/admin') && !value.startsWith('/comptable')) return null;
  return value;
}

/**
 * Résout l'URL d'atterrissage après un login réussi en fonction du rôle.
 * Le rôle `comptable` n'a aucun accès à /admin/* : on l'envoie toujours
 * vers /comptable, même s'il avait demandé un returnTo dans /admin.
 */
function resolveLoginLandingUrl(role, returnTo) {
  const defaultLanding = defaultLandingForRole(role);
  if (isComptable(role)) {
    if (typeof returnTo === 'string' && returnTo.startsWith('/comptable')) return returnTo;
    return defaultLanding;
  }
  if (typeof returnTo === 'string' && returnTo.startsWith('/admin')) return returnTo;
  return defaultLanding;
}

function getOrderStatusBadge(status) {
  switch (status) {
    case 'draft':
      return { label: 'Brouillon', className: 'status-chip status-draft' };
    case 'pending_payment':
      return { label: 'En attente paiement', className: 'status-chip status-en-attente' };
    case 'paid':
      return { label: 'Payée', className: 'status-chip status-paid' };
    case 'processing':
      return { label: 'En préparation', className: 'status-chip status-en-preparation' };
    case 'label_created':
      return { label: 'Étiquette créée', className: 'status-chip status-etiquette' };
    case 'shipped':
      return { label: 'Expédiée', className: 'status-chip status-expediee' };
    case 'delivered':
      return { label: 'Livrée', className: 'status-chip status-livree' };
    case 'completed':
      return { label: 'Terminée', className: 'status-chip status-completed' };
    case 'cancelled':
      return { label: 'Annulée', className: 'status-chip status-annulee' };
    case 'refunded':
      return { label: 'Remboursée', className: 'status-chip status-remboursee' };
    case 'partially_refunded':
      return { label: 'Partiellement remboursée', className: 'status-chip status-remboursee' };
    default:
      return { label: status || '—', className: 'status-chip' };
  }
}

function getCloningStatusBadge(cloningStatus) {
  switch (cloningStatus) {
    case 'pending_label':
      return { label: 'Attente étiquette', className: 'bg-amber-50 text-amber-700 border border-amber-200' };
    case 'label_sent':
      return { label: 'Étiquette envoyée', className: 'bg-blue-50 text-blue-700 border border-blue-200' };
    case 'client_piece_in_transit':
      return { label: 'Pièce client en transit', className: 'bg-indigo-50 text-indigo-700 border border-indigo-200' };
    case 'client_piece_received':
      return { label: 'Pièce client reçue', className: 'bg-cyan-50 text-cyan-700 border border-cyan-200' };
    case 'cloning_in_progress':
      return { label: 'Clonage en cours', className: 'bg-purple-50 text-purple-700 border border-purple-200' };
    case 'cloning_done':
      return { label: 'Clonage terminé', className: 'bg-green-50 text-green-700 border border-green-200' };
    case 'cloning_failed':
      return { label: 'Clonage échoué', className: 'bg-red-50 text-red-700 border border-red-200' };
    default:
      return null;
  }
}

function getReturnStatusBadgeForOrder(returnStatus) {
  switch (returnStatus) {
    case 'pending':
      return { label: 'Retour attendu', className: 'bg-amber-50 text-amber-700 border border-amber-200' };
    case 'label_sent':
      return { label: 'Étiquette retour envoyée', className: 'bg-blue-50 text-blue-700 border border-blue-200' };
    case 'in_transit':
      return { label: 'Retour en transit', className: 'bg-indigo-50 text-indigo-700 border border-indigo-200' };
    case 'received':
      return { label: 'Retour reçu', className: 'bg-cyan-50 text-cyan-700 border border-cyan-200' };
    case 'inspected_ok':
      return { label: 'Inspecté OK', className: 'bg-green-50 text-green-700 border border-green-200' };
    case 'inspected_nok':
      return { label: 'Inspecté NOK', className: 'bg-red-50 text-red-700 border border-red-200' };
    case 'overdue':
      return { label: 'Retour en retard', className: 'bg-red-50 text-red-700 border border-red-200' };
    default:
      return null;
  }
}

function getOrderStatusOptions() {
  return [
    { key: 'pending_payment', label: 'En attente paiement' },
    { key: 'paid', label: 'Payée' },
    { key: 'processing', label: 'En préparation' },
    { key: 'label_created', label: 'Étiquette créée' },
    { key: 'shipped', label: 'Expédiée' },
    { key: 'delivered', label: 'Livrée' },
    { key: 'completed', label: 'Terminée' },
    { key: 'cancelled', label: 'Annulée' },
    { key: 'partially_refunded', label: 'Partiellement remboursée' },
    { key: 'refunded', label: 'Remboursée' },
  ];
}

/* Status options including draft (for draft detail page dropdown) */
function getOrderStatusOptionsWithDraft() {
  return [
    { key: 'draft', label: 'Brouillon' },
    ...getOrderStatusOptions(),
  ];
}

function getOrderTypeLabel(orderType) {
  switch (orderType) {
    case 'exchange': return 'Échange standard';
    case 'exchange_cloning': return 'Échange + Clonage';
    case 'standalone_cloning': return 'Service Clonage TCU';
    case 'standard':
    default:
      return 'Standard';
  }
}

function getCloningStatusOptions() {
  return [
    { key: 'pending_label', label: 'Attente étiquette récupération' },
    { key: 'label_sent', label: 'Étiquette envoyée' },
    { key: 'client_piece_in_transit', label: 'Pièce client en transit' },
    { key: 'client_piece_received', label: 'Pièce client reçue' },
    { key: 'cloning_in_progress', label: 'Clonage en cours' },
    { key: 'cloning_done', label: 'Clonage terminé' },
    { key: 'cloning_failed', label: 'Clonage échoué' },
  ];
}

function getReturnStatusOptions() {
  return [
    { key: 'not_applicable', label: 'Non applicable' },
    { key: 'pending', label: 'Retour attendu (J+30)' },
    { key: 'label_sent', label: 'Étiquette retour envoyée' },
    { key: 'in_transit', label: 'En transit retour' },
    { key: 'received', label: 'Ancien organe reçu' },
    { key: 'inspected_ok', label: 'Inspecté, conforme' },
    { key: 'inspected_nok', label: 'Inspecté, non conforme' },
    { key: 'overdue', label: 'Délai dépassé' },
  ];
}

function getReturnStatusBadge(status) {
  switch (status) {
    case 'accepte':
      return { label: 'Accepté', className: 'bg-green-50 text-green-700' };
    case 'refuse':
      return { label: 'Refusé', className: 'bg-red-50 text-red-700' };
    case 'en_transit':
      return { label: 'En transit', className: 'bg-blue-50 text-blue-700' };
    case 'recu':
      return { label: 'Reçu', className: 'bg-slate-100 text-slate-700' };
    case 'rembourse':
      return { label: 'Remboursé', className: 'bg-green-50 text-green-700' };
    case 'cloture':
      return { label: 'Clôturé', className: 'bg-slate-100 text-slate-700' };
    case 'en_attente':
    default:
      return { label: 'En attente', className: 'bg-amber-50 text-amber-800' };
  }
}

function getReturnStatusOptions() {
  return [
    { key: 'en_attente', label: 'En attente' },
    { key: 'accepte', label: 'Accepté' },
    { key: 'refuse', label: 'Refusé' },
    { key: 'en_transit', label: 'En transit' },
    { key: 'recu', label: 'Reçu' },
    { key: 'rembourse', label: 'Remboursé' },
    { key: 'cloture', label: 'Clôturé' },
  ];
}

async function getAdminLogin(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;
  const creds = getAdminCredentials();

  if (dbConnected) {
    try {
      await ensureAdminUserStoreReady();
    } catch (err) {
      console.error('Initialisation comptes back-office impossible :', err && err.message ? err.message : err);
    }
  }

  const returnTo = getSafeReturnTo(req.query.returnTo) || '/admin';
  const errorMessage = req.session.adminAuthError || null;
  const successMessage = req.session.adminAuthSuccess || null;
  const email = req.session.adminAuthEmail || '';

  delete req.session.adminAuthError;
  delete req.session.adminAuthSuccess;
  delete req.session.adminAuthEmail;

  return renderAdminLoginPage(res, {
    dbConnected,
    errorMessage,
    successMessage,
    email,
    returnTo,
    legacyCreds: creds,
  });
}

async function postAdminLogin(req, res) {
  const creds = getAdminCredentials();
  const dbConnected = mongoose.connection.readyState === 1;
  const email = normalizeEmail(req.body.email);
  const password = normalizeEnvString(req.body.password);
  const returnTo = getSafeReturnTo(req.body.returnTo) || '/admin';

  const ip = getClientIp(req);
  const userAgent = (req.headers && req.headers['user-agent']) || '';

  // Log des tentatives (best-effort, jamais bloquant)
  function logAttempt(success, reason) {
    try {
      const AdminLoginAttempt = require('../models/AdminLoginAttempt');
      AdminLoginAttempt.create({ email, ip, userAgent, success, reason }).catch(() => {});
    } catch (_) {}
  }

  const honeypot = getTrimmedString(req.body && req.body.website);
  if (honeypot) {
    logAttempt(false, 'honeypot');
    return renderAdminLoginPage(res, {
      status: 401,
      dbConnected,
      errorMessage: 'Identifiants incorrects.',
      email,
      returnTo,
      legacyCreds: creds,
    });
  }

  // Rate limit serré : 5 tentatives / 15 min / IP
  const limit = consumeRateLimit(ADMIN_LOGIN_BUCKETS, ip, { limit: 5, windowMs: 15 * 60 * 1000 });
  if (limit.limited) {
    logAttempt(false, 'rate_limited');
    return renderAdminLoginPage(res, {
      status: 429,
      dbConnected,
      errorMessage: 'Trop de tentatives de connexion (max 5 toutes les 15 minutes). Réessayez plus tard.',
      email,
      returnTo,
      legacyCreds: creds,
    });
  }

  if (!email || !password) {
    logAttempt(false, 'missing_fields');
    return renderAdminLoginPage(res, {
      status: 400,
      dbConnected,
      errorMessage: 'Merci de renseigner votre email et votre mot de passe.',
      email,
      returnTo,
      legacyCreds: creds,
    });
  }

  if (dbConnected) {
    let adminUser = null;
    try {
      await ensureAdminUserStoreReady();
      adminUser = await adminUsers.authenticateAdminUser({ email, password });
    } catch (err) {
      console.error('Connexion back-office MongoDB impossible :', err && err.message ? err.message : err);
      adminUser = null;
    }

    if (!adminUser) {
      logAttempt(false, 'bad_credentials');
      return renderAdminLoginPage(res, {
        status: 401,
        dbConnected,
        errorMessage: 'Identifiants incorrects.',
        email,
        returnTo,
        legacyCreds: creds,
      });
    }

    logAttempt(true, 'ok_db');
    const sessionAdmin = adminUsers.sanitizeAdminForSession(adminUser);

    // 2FA : si activée → on stocke un état pending et on redirige vers la page OTP
    if (adminUser.twoFactorEnabled && adminUser.twoFactorSecret) {
      req.session.adminPending2fa = {
        adminUserId: String(adminUser._id),
        sessionAdmin,
        returnTo,
        startedAt: Date.now(),
      };
      return req.session.save(() => res.redirect('/admin/connexion/2fa'));
    }

    // 2FA obligatoire pour les owners (configuration recommandée) — si pas encore activée,
    // on connecte normalement mais on flag pour rappel sur le profil.

    const landingUrl = resolveLoginLandingUrl(sessionAdmin.role, returnTo);

    if (req.session && typeof req.session.regenerate === 'function') {
      return req.session.regenerate((err) => {
        if (err) return res.redirect('/admin/connexion');
        req.session.admin = sessionAdmin;
        return req.session.save(() => {
          adminUsers.touchLastLogin(sessionAdmin.adminUserId).catch(() => {});
          return res.redirect(landingUrl);
        });
      });
    }

    if (!req.session || typeof req.session.save !== 'function') {
      return res.redirect(landingUrl);
    }

    req.session.admin = sessionAdmin;
    return req.session.save(() => {
      adminUsers.touchLastLogin(sessionAdmin.adminUserId).catch(() => {});
      return res.redirect(landingUrl);
    });
  }

  const passwordOk = creds.usesOverride
    ? verifyPassword({ password, salt: creds.passwordSalt, hash: creds.passwordHash })
    : password === normalizeEnvString(creds.password);

  if (email !== creds.email || !passwordOk) {
    logAttempt(false, 'bad_credentials_fallback');
    return renderAdminLoginPage(res, {
      status: 401,
      dbConnected,
      errorMessage: 'Identifiants incorrects.',
      email,
      returnTo,
      legacyCreds: creds,
    });
  }

  logAttempt(true, 'ok_fallback');
  const fallbackAdmin = { email, role: ROLES.OWNER };

  req.session.admin = fallbackAdmin;

  if (req.session && typeof req.session.regenerate === 'function') {
    return req.session.regenerate((err) => {
      if (err) return res.redirect('/admin/connexion');
      req.session.admin = fallbackAdmin;
      return req.session.save(() => res.redirect(returnTo));
    });
  }

  if (!req.session || typeof req.session.save !== 'function') {
    return res.redirect(returnTo);
  }

  req.session.admin = fallbackAdmin;
  return req.session.save(() => res.redirect(returnTo));
}

function getAdminResetTokenFromEnv() {
  return normalizeEnvString(process.env.ADMIN_RESET_TOKEN);
}

function getAdminResetPassword(req, res) {
  const token = getAdminResetTokenFromEnv();
  const enabled = Boolean(token);
  const errorMessage = req.session.adminResetError || null;
  const successMessage = req.session.adminResetSuccess || null;

  delete req.session.adminResetError;
  delete req.session.adminResetSuccess;

  return res.render('admin/reset-password', {
    title: 'Admin - Réinitialisation',
    enabled,
    errorMessage,
    successMessage,
  });
}

async function postAdminResetPassword(req, res) {
  const expected = getAdminResetTokenFromEnv();
  if (!expected) {
    req.session.adminResetError = 'Réinitialisation désactivée (ADMIN_RESET_TOKEN manquant).';
    return res.redirect('/admin/reinitialiser');
  }

  const ip = getClientIp(req);
  const honeypot = getTrimmedString(req.body && req.body.website);
  if (honeypot) {
    req.session.adminResetSuccess = 'Mot de passe admin mis à jour. Vous pouvez vous connecter.';
    return res.redirect('/admin/reinitialiser');
  }

  const limit = consumeRateLimit(ADMIN_RESET_BUCKETS, ip, { limit: 12, windowMs: 10 * 60 * 1000 });
  if (limit.limited) {
    req.session.adminResetError = 'Trop de tentatives. Merci de patienter quelques minutes puis de réessayer.';
    return res.redirect('/admin/reinitialiser');
  }

  const providedToken = normalizeEnvString(req.body && req.body.token);
  const password = normalizeEnvString(req.body && req.body.password);
  const passwordConfirm = normalizeEnvString(req.body && req.body.passwordConfirm);
  const dbConnected = mongoose.connection.readyState === 1;

  if (!providedToken || providedToken !== expected) {
    req.session.adminResetError = 'Code secret invalide.';
    return res.redirect('/admin/reinitialiser');
  }

  if (!password || password.length < 8) {
    req.session.adminResetError = 'Le nouveau mot de passe doit faire au moins 8 caractères.';
    return res.redirect('/admin/reinitialiser');
  }

  if (password !== passwordConfirm) {
    req.session.adminResetError = 'Les deux mots de passe ne correspondent pas.';
    return res.redirect('/admin/reinitialiser');
  }

  if (dbConnected) {
    try {
      await ensureAdminUserStoreReady();
      const updated = await adminUsers.updatePrimaryAdminPassword(password);
      if (!updated || !updated.ok) {
        req.session.adminResetError = 'Impossible de mettre à jour le compte principal pour le moment.';
        return res.redirect('/admin/reinitialiser');
      }

      req.session.adminAuthSuccess = 'Mot de passe admin mis à jour. Vous pouvez vous connecter.';
      return res.redirect('/admin/connexion');
    } catch (err) {
      req.session.adminResetError = 'Impossible de mettre à jour le mot de passe (erreur interne).';
      return res.redirect('/admin/reinitialiser');
    }
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  if (!hash) {
    req.session.adminResetError = 'Impossible de sécuriser le mot de passe (erreur interne).';
    return res.redirect('/admin/reinitialiser');
  }

  const ok = writeAdminCredentialsFile({ salt, hash });
  if (!ok) {
    req.session.adminResetError = 'Impossible d’enregistrer le mot de passe (droits serveur).';
    return res.redirect('/admin/reinitialiser');
  }

  req.session.adminAuthSuccess = 'Mot de passe admin mis à jour. Vous pouvez vous connecter.';
  return res.redirect('/admin/connexion');
}

function postAdminLogout(req, res) {
  delete req.session.admin;
  if (!req.session || typeof req.session.save !== 'function') {
    return res.redirect('/admin/connexion');
  }
  return req.session.save(() => res.redirect('/admin/connexion'));
}

async function getAdminDashboard(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const role = req.session.admin && req.session.admin.role;
    const showFinancials = hasAbility(role, 'dashboard.financial');

    if (!dbConnected) {
      return res.render('admin/dashboard', {
        title: 'Admin - Dashboard',
        dbConnected,
        showFinancials,
        kpis: {},
        pipeline: { pendingLabel: 0, labelSent: 0, pieceInTransit: 0, pieceReceived: 0, cloningInProgress: 0, cloningDone: 0, cloningFailed: 0 },
        weeklyChart: { labels: ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'], values: [0, 0, 0, 0, 0, 0, 0], prevValues: [0, 0, 0, 0, 0, 0, 0] },
        monthlyChart: { labels: [], values: [] },
        period: { key: '6m', label: '6 derniers mois', from: '', to: '', granularity: 'month' },
        periodKpis: null,
        activities: [],
      });
    }

    const now = new Date();
    /* « Aujourd'hui » et « ce mois » au calendrier de PARIS, quel que soit le fuseau
       du serveur (voir services/heureParis.js). */
    const heureParis = require('../services/heureParis');
    const startToday = heureParis.minuitParis(now);
    const startMonth = heureParis.debutMoisParis(now);

    /* ── Sélecteur de période (presets ou dates exactes ?from=&to=) ── */
    const PERIOD_KEYS = ['7d', '30d', '90d', '6m', '12m', 'year'];
    const parsePeriodDate = (s) => {
      const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim()) : null;
      if (!m) return null;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const _pFrom = parsePeriodDate(req.query.from);
    const _pTo = parsePeriodDate(req.query.to);
    let periodKey;
    let rangeStart;
    let rangeEnd;
    if (_pFrom && _pTo && _pFrom <= _pTo) {
      periodKey = 'custom';
      rangeStart = new Date(_pFrom); rangeStart.setHours(0, 0, 0, 0);
      rangeEnd = new Date(_pTo); rangeEnd.setHours(23, 59, 59, 999);
    } else {
      periodKey = (typeof req.query.period === 'string' && PERIOD_KEYS.includes(req.query.period.trim()))
        ? req.query.period.trim() : '6m';
      rangeEnd = new Date(now);
      rangeStart = new Date(now);
      if (periodKey === '7d') rangeStart.setDate(rangeStart.getDate() - 6);
      else if (periodKey === '30d') rangeStart.setDate(rangeStart.getDate() - 29);
      else if (periodKey === '90d') rangeStart.setDate(rangeStart.getDate() - 89);
      else if (periodKey === '6m') { rangeStart.setMonth(rangeStart.getMonth() - 5); rangeStart.setDate(1); }
      else if (periodKey === '12m') { rangeStart.setMonth(rangeStart.getMonth() - 11); rangeStart.setDate(1); }
      else if (periodKey === 'year') { rangeStart = new Date(now.getFullYear(), 0, 1); }
      rangeStart.setHours(0, 0, 0, 0);
    }
    const rangeDays = Math.max(1, Math.round((rangeEnd - rangeStart) / 86400000));
    const periodGranularity = rangeDays <= 92 ? 'day' : 'month';
    const _periodLabels = { '7d': '7 derniers jours', '30d': '30 derniers jours', '90d': '90 derniers jours', '6m': '6 derniers mois', '12m': '12 derniers mois', year: 'Cette année', custom: 'Période personnalisée' };
    const _toInputDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const periodInfo = {
      key: periodKey,
      label: _periodLabels[periodKey] || '6 derniers mois',
      from: _toInputDate(rangeStart),
      to: _toInputDate(rangeEnd),
      granularity: periodGranularity,
    };

    const excludeCancelled = { status: { $nin: ['cancelled', 'draft', 'refunded'] }, archived: { $ne: true }, deletedAt: null };

    /*
     * Filtre "CA encaissé" : ne compte QUE les commandes dont le paiement est confirmé.
     * Robuste aux données legacy : accepte soit un status post-paiement, soit un
     * paymentStatus confirmé (Mollie/Scalapay "paid"/"captured"/"completed").
     * Exclut explicitement les statuts non payés ou annulés pour couvrir les statuts
     * legacy éventuels ("pending", "canceled", "pending_payment"…).
     */
    const paidOnly = {
      archived: { $ne: true },
      deletedAt: null,
      status: { $nin: ['draft', 'pending_payment', 'pending', 'cancelled', 'canceled', 'refunded'] },
      $or: [
        { paymentStatus: { $in: ['paid', 'captured', 'completed'] } },
        { status: { $in: ['paid', 'processing', 'label_created', 'shipped', 'delivered', 'completed'] } },
      ],
    };

    /* CA = total payé MOINS la caution de consigne encaissée (remboursable, hors TVA),
       comme l'export comptable (services/accountingService.js). Avant, les cautions
       gonflaient le CA, le panier moyen et les graphiques du tableau de bord. */
    const CA_HORS_CAUTION = {
      $max: [0, { $subtract: [{ $ifNull: ['$totalCents', 0] }, { $ifNull: ['$consigne.chargedTotalCents', 0] }] }],
    };

    /* ── KPIs financiers (owner uniquement) ── */
    let revenueTodayCents = 0;
    let revenueMonthCents = 0;
    let revenueYesterdayCents = 0;
    let revenuePrevMonthToDateCents = 0;
    let averageBasketCents = 0;
    let ordersThisMonth = 0;
    let topProducts = [];
    let weekLabels = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
    let weekValues = [0, 0, 0, 0, 0, 0, 0];
    let prevWeekValues = [0, 0, 0, 0, 0, 0, 0];
    let monthLabels = [];
    let monthValues = [];
    let periodRevenueCents = 0;
    let periodOrders = 0;
    let periodAvgBasketCents = 0;

    if (showFinancials) {
      // CA encaissé strict : statuts payés uniquement (exclut pending_payment)
      const revenueTodayAgg = await Order.aggregate([
        { $match: { createdAt: { $gte: startToday }, ...paidOnly } },
        { $group: { _id: null, total: { $sum: CA_HORS_CAUTION } } },
      ]);
      const revenueMonthAgg = await Order.aggregate([
        { $match: { createdAt: { $gte: startMonth }, ...paidOnly } },
        { $group: { _id: null, total: { $sum: CA_HORS_CAUTION } } },
      ]);

      revenueTodayCents = revenueTodayAgg && revenueTodayAgg[0] ? Number(revenueTodayAgg[0].total) : 0;
      revenueMonthCents = revenueMonthAgg && revenueMonthAgg[0] ? Number(revenueMonthAgg[0].total) : 0;

      /* Comparaison RÉELLE avec le mois dernier, à date égale (du 1er au même jour/heure).
         Remplace les « +5.2 % » et « +12 % » écrits en dur dans la vue. */
      const debutMoisPrecedent = heureParis.debutMoisParis(now, -1);
      // Même durée écoulée depuis le 1er ; plafonnée à la fin du mois précédent (31 → mois de 30 j).
      const memeMomentMoisPrecedent = new Date(Math.min(
        debutMoisPrecedent.getTime() + (now.getTime() - startMonth.getTime()),
        startMonth.getTime() - 1
      ));
      const revenuePrevMonthAgg = await Order.aggregate([
        { $match: { createdAt: { $gte: debutMoisPrecedent, $lte: memeMomentMoisPrecedent }, ...paidOnly } },
        { $group: { _id: null, total: { $sum: CA_HORS_CAUTION } } },
      ]);
      revenuePrevMonthToDateCents = revenuePrevMonthAgg && revenuePrevMonthAgg[0] ? Number(revenuePrevMonthAgg[0].total) : 0;

      /* ── Weekly bar chart data (last 7 days + previous 7 days) ── */
      const weekStart = heureParis.minuitParis(now, -6);
      const prevWeekStart = heureParis.minuitParis(now, -13);

      const dailyRevenueAgg = await Order.aggregate([
        { $match: { createdAt: { $gte: prevWeekStart }, ...paidOnly } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Europe/Paris' } },
            total: { $sum: CA_HORS_CAUTION },
          },
        },
      ]);
      const dailyMap = new Map(dailyRevenueAgg.map((d) => [d._id, d.total]));

      weekLabels = [];
      weekValues = [];
      prevWeekValues = [];
      const dayNames = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
      /* Jours au calendrier de Paris, comme le $dateToString ci-dessus. Avant :
         toISOString() (UTC) — sur un serveur réglé à l'heure de Paris, minuit local
         = 23 h UTC la veille, donc chaque barre affichait les ventes de la VEILLE. */
      const MIDI = 12 * 3600 * 1000;
      for (let i = 0; i < 7; i++) {
        const d = new Date(heureParis.minuitParis(now, i - 6).getTime() + MIDI);
        const jp = heureParis.partiesParis(d);
        weekLabels.push(dayNames[jp.jourSemaine] + ' ' + jp.jour);
        weekValues.push(Math.round((dailyMap.get(heureParis.cleJourParis(d)) || 0) / 100));

        const pd = new Date(heureParis.minuitParis(now, i - 13).getTime() + MIDI);
        prevWeekValues.push(Math.round((dailyMap.get(heureParis.cleJourParis(pd)) || 0) / 100));
      }
      revenueYesterdayCents = Number(dailyMap.get(heureParis.cleJourParis(new Date(startToday.getTime() - MIDI))) || 0);

      /* ── Série C.A. sur la PÉRIODE sélectionnée (granularité jour ou mois) ── */
      const _revFmt = periodGranularity === 'day' ? '%Y-%m-%d' : '%Y-%m';
      const revenueAgg = await Order.aggregate([
        { $match: { createdAt: { $gte: rangeStart, $lte: rangeEnd }, ...paidOnly } },
        {
          $group: {
            _id: { $dateToString: { format: _revFmt, date: '$createdAt', timezone: 'Europe/Paris' } },
            total: { $sum: CA_HORS_CAUTION },
            count: { $sum: 1 },
          },
        },
      ]);
      const revenueMap = new Map(revenueAgg.map((r) => [r._id, r]));
      const monthNamesFR = ['Jan', 'Fév', 'Mar', 'Avr', 'Mai', 'Juin', 'Juil', 'Août', 'Sep', 'Oct', 'Nov', 'Déc'];
      monthLabels = [];
      monthValues = [];
      if (periodGranularity === 'day') {
        const dayKeyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
        const dayLabelFmt = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: 'short' });
        const cur = new Date(rangeStart); cur.setHours(12, 0, 0, 0);
        let guard = 0;
        while (cur <= rangeEnd && guard < 400) {
          const e = revenueMap.get(dayKeyFmt.format(cur));
          monthLabels.push(dayLabelFmt.format(cur));
          monthValues.push(Math.round((e ? e.total : 0) / 100));
          cur.setDate(cur.getDate() + 1);
          guard += 1;
        }
      } else {
        const cur = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), 15, 12, 0, 0);
        let guard = 0;
        while (cur <= rangeEnd && guard < 60) {
          const key = cur.getFullYear() + '-' + String(cur.getMonth() + 1).padStart(2, '0');
          const e = revenueMap.get(key);
          monthLabels.push(monthNamesFR[cur.getMonth()] + ' ' + cur.getFullYear());
          monthValues.push(Math.round((e ? e.total : 0) / 100));
          cur.setMonth(cur.getMonth() + 1);
          guard += 1;
        }
      }

      /* ── KPIs sur la période sélectionnée ── */
      const periodAgg = await Order.aggregate([
        { $match: { createdAt: { $gte: rangeStart, $lte: rangeEnd }, ...paidOnly } },
        { $group: { _id: null, total: { $sum: CA_HORS_CAUTION }, count: { $sum: 1 } } },
      ]);
      periodRevenueCents = periodAgg && periodAgg[0] ? Number(periodAgg[0].total) : 0;
      periodOrders = periodAgg && periodAgg[0] ? Number(periodAgg[0].count) : 0;
      periodAvgBasketCents = periodOrders > 0 ? Math.round(periodRevenueCents / periodOrders) : 0;

      /* ── Average basket + top products (basés sur commandes payées) ── */
      ordersThisMonth = await Order.countDocuments({ createdAt: { $gte: startMonth }, ...paidOnly });
      averageBasketCents = ordersThisMonth > 0 ? Math.round(revenueMonthCents / ordersThisMonth) : 0;

      const topProductsAgg = await Order.aggregate([
        { $match: { createdAt: { $gte: startMonth }, ...paidOnly } },
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.name',
            totalQty: { $sum: '$items.quantity' },
            totalRevenue: { $sum: '$items.lineTotalCents' },
          },
        },
        { $sort: { totalQty: -1 } },
        { $limit: 3 },
      ]);
      topProducts = topProductsAgg.map((p) => ({
        name: p._id || 'Sans nom',
        qty: p.totalQty,
        revenue: formatEuro(p.totalRevenue),
      }));
    }

    /* ── KPIs opérationnels (tous les admins) ── */
    const pendingOrdersCount = await Order.countDocuments({ status: 'pending_payment', archived: { $ne: true }, deletedAt: null });
    const stockAlertsCount = await Product.countDocuments({ stockQty: { $gte: 1, $lte: 2 }, isPublished: { $ne: false } });

    const latestOrders = await Order.find({ archived: { $ne: true }, deletedAt: null })
      .sort({ createdAt: -1 })
      .limit(8)
      .select('_id number userId accountType totalCents createdAt status')
      .lean();

    const userIds = latestOrders
      .map((o) => (o && o.userId ? String(o.userId) : null))
      .filter(Boolean)
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    const users = await User.find({ _id: { $in: userIds } })
      .select('_id firstName lastName email companyName accountType')
      .lean();
    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const activities = latestOrders.map((o) => {
      const u = o.userId ? userMap.get(String(o.userId)) : null;
      const customer = u
        ? u.accountType === 'pro'
          ? u.companyName || `${u.firstName} ${u.lastName}`
          : `${u.firstName} ${u.lastName}`
        : 'Client';

      return {
        id: String(o._id),
        number: o.number,
        accountType: o.accountType,
        customer,
        total: showFinancials ? formatEuro(o.totalCents) : null,
        when: formatDateTimeFR(o.createdAt),
        statusBadge: getOrderStatusBadge(o.status),
      };
    });

    // Pipeline clonage counts
    let pipeline = { pendingLabel: 0, labelSent: 0, pieceInTransit: 0, pieceReceived: 0, cloningInProgress: 0, cloningDone: 0, cloningFailed: 0 };
    try {
      pipeline = await computePipelineCounts();
    } catch (_) { /* ignore */ }

    /* Santé de la traduction allemande. Deux pannes silencieuses en deux jours
       ont montré que le mécanisme se tait quand il déraille : on l'affiche donc
       là où on regarde. Best-effort — un tableau de bord ne tombe pas parce
       qu'un compteur secondaire a échoué. */
    let santeDe = null;
    try {
      santeDe = await require('../services/santeTraductionDe').etatTraductionDe();
    } catch (_) { /* ignore */ }

    /* Santé du SMS d'accusé de réception. Même raison : le 25/09/2026, Ringover
       s'est mis à tout refuser et le mécanisme a continué sans un mot pendant
       19 jours — 692 clients appelés sans réponse. Best-effort. */
    let santeSms = null;
    try {
      santeSms = await require('../services/santeSmsRingover').etatSmsRingover();
    } catch (_) { /* ignore */ }

    return res.render('admin/dashboard', {
      title: 'Admin - Dashboard',
      dbConnected,
      showFinancials,
      kpis: {
        revenueToday: showFinancials ? formatEuro(revenueTodayCents) : null,
        revenueMonth: showFinancials ? formatEuro(revenueMonthCents) : null,
        revenueYesterday: showFinancials ? formatEuro(revenueYesterdayCents) : null,
        revenuePrevMonthToDate: showFinancials ? formatEuro(revenuePrevMonthToDateCents) : null,
        // Évolution en % vs même période du mois dernier ; null si rien à comparer.
        revenueMonthTrendPct: showFinancials && revenuePrevMonthToDateCents > 0
          ? Math.round(((revenueMonthCents - revenuePrevMonthToDateCents) / revenuePrevMonthToDateCents) * 100)
          : null,
        pendingOrdersCount,
        stockAlertsCount,
        averageBasket: showFinancials ? formatEuro(averageBasketCents) : null,
        ordersThisMonth: showFinancials ? ordersThisMonth : null,
        topProducts: showFinancials ? topProducts : [],
      },
      santeDe,
      santeSms,
      pipeline,
      weeklyChart: { labels: weekLabels, values: weekValues, prevValues: prevWeekValues },
      monthlyChart: { labels: monthLabels, values: monthValues },
      period: periodInfo,
      periodKpis: showFinancials ? {
        revenue: formatEuro(periodRevenueCents),
        orders: periodOrders,
        avgBasket: formatEuro(periodAvgBasketCents),
      } : null,
      activities,
    });
  } catch (err) {
    return next(err);
  }
}

/* ─── Files de traitement des commandes (liste /admin/commandes) ───────────── */

const LIBELLES_CLONAGE = {
  pending_label: 'Étiquette récup à envoyer',
  label_sent: 'Étiquette récup envoyée',
  client_piece_in_transit: 'Pièce client en transit',
  client_piece_received: 'Pièce client reçue',
  cloning_in_progress: 'Clonage en cours',
  cloning_done: 'Clonage terminé',
  cloning_failed: 'Clonage échoué',
};

const CANAUX_COMMANDE = {
  website: { label: 'Web', icon: 'language' },
  phone: { label: 'Tél', icon: 'call' },
  email: { label: 'Email', icon: 'mail' },
  whatsapp: { label: 'WA', icon: 'chat' },
  leboncoin: { label: 'LBC', icon: 'sell' },
  marketplace: { label: 'Mktp', icon: 'storefront' },
  salon: { label: 'Salon', icon: 'groups' },
  manual: { label: 'Manuel', icon: 'edit_note' },
  other: { label: 'Autre', icon: 'more_horiz' },
};

/* Une date de livraison n'a plus de sens à annoncer une fois la commande
   livrée, terminée, annulée ou remboursée. */
function LIVRAISON_ANNONCABLE(status) {
  return !['draft', 'delivered', 'completed', 'cancelled', 'refunded', 'partially_refunded'].includes(status);
}

/** « 2026-09-16 » en heure de Paris, pour un <input type="date">. */
function dateSaisie(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
}

/** « 16/09 » en heure de Paris. */
function dateCourte(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Paris' });
}

function envoisClient(o) {
  return (Array.isArray(o.shipments) ? o.shipments : [])
    .filter((s) => s && String(s.trackingNumber || '').trim() && !/r[ée]cup[ée]ration clonage/i.test(String(s.label || '')));
}

function dernierPassage(o, statut) {
  const h = Array.isArray(o.statusHistory) ? o.statusHistory : [];
  for (let i = h.length - 1; i >= 0; i--) if (h[i] && h[i].status === statut && h[i].changedAt) return h[i].changedAt;
  return null;
}

/**
 * Ce que la liste « files » ajoute à une ligne : file, retard, appro, action
 * suivante, et les données du panneau latéral. Tout est calculé ici, côté
 * serveur, par commandesFiles : le JavaScript de la page ne fait qu'afficher.
 */
function champsFilesCommande(o, { user = null, noteInfo = null, maintenant = new Date(), total = '', date = '' } = {}) {
  const id = String(o._id);
  const appro = commandesFiles.approEffectif(o);
  const infoAppro = commandesFiles.APPRO[appro];
  const action = commandesFiles.actionSuivante(o);
  const possibles = commandesFiles.actionsPossibles(o);
  const retard = commandesFiles.retard(o, maintenant);
  const partie = ['shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'partially_refunded'].includes(o.status);
  const serviceClonage = o.orderType === 'standalone_cloning';
  const envois = envoisClient(o);
  const dernierEnvoi = envois.length ? envois[envois.length - 1] : null;
  const items = (Array.isArray(o.items) ? o.items : []).filter(Boolean);
  const premier = items[0] || null;
  const autres = items.length - 1;
  const statusBadge = getOrderStatusBadge(o.status);
  const orderTypeLabel = getOrderTypeLabel(o.orderType);

  let sousStatut = null;
  if (o.status === 'label_created') {
    sousStatut = { texte: 'Étiquette prête, pas encore partie', icon: 'label', ton: 'ambre' };
  } else if (o.status === 'shipped' && dernierEnvoi) {
    sousStatut = { texte: [dernierEnvoi.carrier, dernierEnvoi.trackingNumber].filter(Boolean).join(' · '), icon: 'local_shipping', ton: 'bleu' };
  } else if (commandesFiles.retourAttendu(o) && ['delivered', 'completed'].includes(o.status)) {
    const echeance = o.returnDates && o.returnDates.returnDueDate ? new Date(o.returnDates.returnDueDate) : null;
    const enRetard = o.returnStatus === 'overdue' || (echeance && echeance.getTime() < maintenant.getTime());
    sousStatut = enRetard
      ? { texte: 'Retour consigne en retard', icon: 'assignment_return', ton: 'rouge' }
      : { texte: echeance ? `Retour consigne attendu avant le ${dateCourte(echeance)}` : 'Retour consigne attendu', icon: 'assignment_return', ton: 'ambre' };
  } else if ((o.orderType === 'exchange_cloning' || serviceClonage) && LIBELLES_CLONAGE[o.cloningStatus]) {
    sousStatut = { texte: LIBELLES_CLONAGE[o.cloningStatus], icon: 'memory', ton: o.cloningStatus === 'cloning_failed' ? 'rouge' : 'violet' };
  }

  const telephone = (user && user.phone) || (o.shippingAddress && o.shippingAddress.phone) || '';
  const nomClient = user
    ? (user.accountType === 'pro' ? (user.companyName || `${user.firstName} ${user.lastName}`) : `${user.firstName} ${user.lastName}`)
    : ((o.shippingAddress && o.shippingAddress.fullName) || 'Client');
  const canal = CANAUX_COMMANDE[(o.source && o.source.channel) || 'website'] || CANAUX_COMMANDE.other;
  const s = o.sourcing || {};
  const echeanceFournisseur = sourcingStatus.dueDate({ ...s, status: s.status });

  /* Date de livraison annoncée au client (≠ réception fournisseur, interne). */
  const estimation = o.deliveryEstimate || {};
  const notifs = o.notifications || {};
  const dateLivraison = dateSaisie(estimation.date);
  const annonceePour = String(notifs.deliveryEstimateSentFor || '');
  const livraisonPertinente = LIVRAISON_ANNONCABLE(o.status);
  let livraison = null;
  if (livraisonPertinente && dateLivraison) {
    const depassee = dateLivraison < dateSaisie(maintenant) && ['pending_payment', ...commandesFiles.AVANT_EXPEDITION].includes(o.status);
    livraison = {
      texte: depassee ? `Livraison annoncée au ${dateCourte(estimation.date)} dépassée` : `Livraison prévue le ${dateCourte(estimation.date)}`,
      ton: depassee ? 'rouge' : 'bleu',
      prevenu: annonceePour === dateLivraison,
    };
  }

  /* Avancement : Payée → Appro tranchée → Pièce reçue → Étiquette → Expédiée → Livrée. */
  const atteint = {
    paid: !['draft', 'pending_payment'].includes(o.status),
    sourced: appro !== 'a_verifier' || serviceClonage,
    received: appro === 'en_stock' || serviceClonage,
    label_created: ['label_created', 'shipped', 'delivered', 'completed'].includes(o.status),
    shipped: ['shipped', 'delivered', 'completed'].includes(o.status),
    delivered: ['delivered', 'completed'].includes(o.status),
  };
  const dates = {
    paid: dernierPassage(o, 'paid') || o.createdAt,
    sourced: s.updatedAt,
    received: appro === 'en_stock' ? s.updatedAt : null,
    label_created: dernierPassage(o, 'label_created'),
    shipped: dernierPassage(o, 'shipped'),
    delivered: dernierPassage(o, 'delivered'),
  };
  const etapes = [
    ['paid', 'Payée'], ['sourced', 'Appro tranchée'], ['received', 'Pièce reçue atelier'],
    ['label_created', 'Étiquette créée'], ['shipped', 'Expédiée'], ['delivered', 'Livrée'],
  ];
  const premiereNonAtteinte = etapes.findIndex(([cle]) => !atteint[cle]);
  const avancement = etapes.map(([cle, label], i) => ({
    label,
    etat: atteint[cle] ? 'fait' : (i === premiereNonAtteinte ? 'courant' : 'avenir'),
    meta: atteint[cle] ? (dateCourte(dates[cle]) || 'fait') : (i === premiereNonAtteinte ? 'en cours' : ''),
  }));

  const filesApres = {};
  for (const idAction of possibles) filesApres[idAction] = commandesFiles.filesApres(o, idAction);

  const reference = premier ? String(premier.sku || '').trim() : '';
  const recherche = [
    o.number, nomClient, user && user.email, reference,
    ...items.map((it) => `${it.name} ${it.sku || ''}`),
    ...envois.map((e) => e.trackingNumber),
  ].filter(Boolean).join(' ').toLowerCase();

  return {
    statusKey: o.status,
    files: commandesFiles.files(o),
    etat: { status: o.status, appro },
    retard,
    action,
    actionsPossibles: possibles,
    filesApres,
    appro: {
      cle: appro,
      label: serviceClonage ? 'Service clonage' : infoAppro.label,
      icon: serviceClonage ? 'memory' : infoAppro.icon,
      ton: (partie || serviceClonage) ? 'neutre-fin' : infoAppro.ton,
      suite: partie ? 'Rien à faire côté appro' : (serviceClonage ? 'Pas de pièce à sourcer' : infoAppro.suite),
      pertinente: !partie && !serviceClonage && commandesFiles.AVANT_EXPEDITION.includes(o.status),
    },
    alerteAppro: commandesFiles.alerteAppro(o, maintenant),
    sousStatut,
    livraison,
    canal,
    pieceResume: premier ? `${premier.quantity || 1} × ${premier.name}${autres > 0 ? ` + ${autres} autre${autres > 1 ? 's' : ''}` : ''}` : '—',
    reference,
    recherche,
    panneau: {
      id,
      number: o.number,
      statusLabel: statusBadge.label,
      statusKey: o.status,
      subline: [date, o.accountType === 'pro' ? 'Professionnel' : 'Particulier', orderTypeLabel].filter(Boolean).join(' · '),
      vehicule: identifiantsVehicule(o),
      avancement,
      appro: {
        cle: appro,
        brut: sourcingStatus.normalizeStatus(s.status),
        pertinente: !partie && !serviceClonage,
        commandeeLe: dateSaisie(s.orderedAt),
        receptionPrevue: dateSaisie(echeanceFournisseur),
        delaiJours: Number.isFinite(s.expectedDays) ? s.expectedDays : null,
        note: s.note || '',
        fournisseur: (o.purchase && o.purchase.supplier) || '',
        majLe: dateCourte(s.updatedAt),
        majPar: s.updatedBy || '',
      },
      livraison: {
        pertinente: livraisonPertinente,
        date: dateLivraison,
        annonceePour,
        annonceeLe: dateCourte(notifs.deliveryEstimateSentAt),
        aujourdhui: dateSaisie(maintenant),
        emailClient: Boolean(user && user.email),
      },
      pieces: items.map((it) => ({ qte: it.quantity || 1, nom: it.name, sku: it.sku || '' })),
      montant: total,
      paiement: statusBadge.label,
      envois: envois.map((e) => ({ label: e.label || '', transporteur: e.carrier || '', suivi: e.trackingNumber, le: dateCourte(e.createdAt) })),
      client: { nom: nomClient, email: (user && user.email) || '', telephone },
      notes: noteInfo ? noteInfo.count : 0,
      clonage: o.orderType === 'exchange_cloning' || serviceClonage,
      action,
      actionsPossibles: possibles,
      etat: { status: o.status, appro },
      filesApres,
    },
  };
}

/**
 * Compteurs des files, résumé et identifiants par file, à partir des seules
 * commandes EN COURS (avant expédition, expédiées, livrées) — une projection
 * légère : quelques centaines de commandes, pas le catalogue. « Toutes »
 * compte, elle, toutes les commandes actives.
 */
async function chargerFilesCommandes(maintenant = new Date()) {
  const base = { archived: { $ne: true }, deletedAt: null };
  const [enCours, toutesActives] = await Promise.all([
    Order.find({ ...base, status: { $in: [...commandesFiles.AVANT_EXPEDITION, 'shipped', 'delivered'] } })
      .select('_id status orderType sourcing statusHistory.status statusHistory.changedAt shipments.label shipments.trackingNumber shipments.createdAt returnStatus cloningStatus purchase.supplier createdAt consigne.lines.receivedAt')
      .lean(),
    Order.countDocuments({ ...base, status: { $ne: 'draft' } }),
  ]);
  const compteurs = commandesFiles.compter(enCours, maintenant);
  compteurs.all.total = toutesActives;
  const idsParFile = {};
  for (const id of commandesFiles.IDS_FILES) idsParFile[id] = [];
  for (const o of enCours) for (const f of commandesFiles.files(o)) idsParFile[f].push(o._id);
  return { compteurs, resume: commandesFiles.resume(enCours, maintenant), idsParFile };
}

/**
 * Une ligne de la liste des commandes (et le panneau latéral qui la détaille).
 * Partagée par la page et par les endpoints qui renvoient une ligne à jour
 * après une action.
 */
function construireLigneCommande(o, { userMap = new Map(), noteMap = new Map(), maintenant = new Date() } = {}) {
  const u = o.userId ? userMap.get(String(o.userId)) : null;
  const customer = u
    ? u.accountType === 'pro'
      ? u.companyName || `${u.firstName} ${u.lastName}`
      : `${u.firstName} ${u.lastName}`
    : 'Client';

  const itemCount = Array.isArray(o.items)
    ? o.items.reduce((sum, it) => {
        if (!it || !Number.isFinite(it.quantity)) return sum;
        return sum + it.quantity;
      }, 0)
    : 0;

  const hasCloningItem = Array.isArray(o.items) && o.items.some((it) => it && it.itemType === 'exchange_cloning');

  const noteInfo = noteMap.get(String(o._id));

  // Compute return days info for exchange orders (NOT exchange_cloning)
  let returnDaysLeft = null;
  let returnDaysTotal = 30;
  if (o.orderType === 'exchange' && o.returnStatus === 'pending' && o.returnDates && o.returnDates.returnDueDate) {
    const now = new Date();
    const due = new Date(o.returnDates.returnDueDate);
    returnDaysLeft = Math.ceil((due.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
  }

  // Cloning tracking info
  const cloningTrackingNumber = o.cloningTracking && o.cloningTracking.trackingNumber ? o.cloningTracking.trackingNumber : '';

  return {
    id: String(o._id),
    number: o.number,
    date: formatDateTimeFR(o.createdAt),
    archived: !!o.archived,
    archivedAt: o.archivedAt ? formatDateTimeFR(o.archivedAt) : '',
    archivedBy: o.archivedBy || '',
    deletedAt: o.deletedAt ? formatDateTimeFR(o.deletedAt) : '',
    deletedAtRaw: o.deletedAt || null,
    deletedBy: o.deletedBy || '',
    deleteReason: o.deleteReason || '',
    customer,
    customerEmail: u && u.email ? u.email : '',
    accountType: o.accountType,
    itemCount,
    hasCloningItem,
    total: formatEuro(o.totalCents),
    statusBadge: getOrderStatusBadge(o.status),
    orderType: o.orderType || 'standard',
    orderTypeLabel: getOrderTypeLabel(o.orderType),
    cloningStatus: o.cloningStatus || null,
    cloningStatusBadge: (o.orderType === 'exchange_cloning' || o.orderType === 'standalone_cloning') ? getCloningStatusBadge(o.cloningStatus) : null,
    cloningTrackingNumber,
    returnStatus: o.returnStatus || 'not_applicable',
    returnDaysLeft,
    sourcing: (() => {
      const s = o.sourcing || {};
      const st = sourcingStatus.normalizeStatus(s.status);
      const lbl = sourcingStatus.LABELS[st];
      const due = sourcingStatus.dueDate(s);
      return {
        status: st,
        label: lbl.label,
        badge: lbl.badge,
        dot: lbl.dot,
        orderedAt: s.orderedAt ? formatDateTimeFR(s.orderedAt) : '',
        expectedDays: Number.isFinite(s.expectedDays) ? s.expectedDays : null,
        dueDate: due ? formatDateTimeFR(due) : '',
        overdue: sourcingStatus.isOverdue(s),
        note: s.note || '',
        // Sourcing pertinent uniquement avant expédition.
        relevant: sourcingStatus.PRESHIP_STATUSES.indexOf(o.status) !== -1,
      };
    })(),
    notesCount: noteInfo ? noteInfo.count : 0,
    hasImportantNote: noteInfo ? !!noteInfo.hasImportant : false,
    lastNotePreview: noteInfo && noteInfo.lastContent ? noteInfo.lastContent.substring(0, 100) : '',
    lastNoteAuthor: noteInfo ? noteInfo.lastAuthor || '' : '',
    lastNoteDate: noteInfo && noteInfo.lastDate ? formatDateTimeFR(noteInfo.lastDate) : '',
    isManual: !!o.isManual,
    sourceChannel: o.source && o.source.channel ? o.source.channel : 'website',
    attribution: formatAttribution(o.attribution, formatDateTimeFR),
    docCount: (Array.isArray(o.documents) ? o.documents.length : 0)
      + (Array.isArray(o.shipments) ? o.shipments.filter((s) => s && s.document).length : 0),
    hasShippingLabel: Array.isArray(o.documents) && o.documents.some((d) => d && d.docType === 'etiquette_envoi'),
    lastShippingLabelUrl: (function() {
      // Check direct documents for etiquette_envoi first (most recent)
      if (Array.isArray(o.documents)) {
        const labels = o.documents.filter((d) => d && d.docType === 'etiquette_envoi');
        if (labels.length) {
          const last = labels[labels.length - 1];
          return `/admin/commandes/${String(o._id)}/documents/${String(last._id)}/view`;
        }
      }
      // Fallback: shipment documents with "Envoi" label
      if (Array.isArray(o.shipments)) {
        const withDoc = o.shipments.filter((s) => s && s.document && (s.label === 'Envoi' || s.label === 'Envoi partiel'));
        if (withDoc.length) {
          const last = withDoc[withDoc.length - 1];
          return `/admin/commandes/${String(o._id)}/suivi/${String(last._id)}/document`;
        }
      }
      return '';
    })(),
  ...champsFilesCommande(o, { user: u, noteInfo, maintenant, total: formatEuro(o.totalCents), date: formatDateTimeFR(o.createdAt) }),
  };
}

/**
 * Ce que les files ne portent pas et que le bandeau d'alertes disait : retours
 * de consigne en retard et étapes de clonage bloquées. Les alertes d'appro,
 * elles, sont devenues les files.
 */
function autresSuivisCommandes(alertes) {
  const a = alertes || {};
  const pluriel = (n, un, plusieurs) => (n > 1 ? plusieurs : un);
  return [
    a.overdueReturns > 0 && { href: '/admin/commandes?file=all&orderType=exchange&returnFilter=overdue', ton: 'rouge', icon: 'assignment_return', texte: `${a.overdueReturns} ${pluriel(a.overdueReturns, 'retour consigne en retard', 'retours consigne en retard')}` },
    a.failedClonings > 0 && { href: '/admin/commandes?file=all&orderType=exchange_cloning&cloningStatus=cloning_failed', ton: 'rouge', icon: 'warning', texte: `${a.failedClonings} ${pluriel(a.failedClonings, 'clonage échoué', 'clonages échoués')}` },
    a.pieceWaiting > 0 && { href: '/admin/commandes?file=all&orderType=exchange_cloning&cloningStatus=label_sent', ton: 'ambre', icon: 'schedule', texte: `${a.pieceWaiting} ${pluriel(a.pieceWaiting, 'pièce client attendue', 'pièces client attendues')} depuis plus de 10 j` },
    a.cloningLong > 0 && { href: '/admin/commandes?file=all&orderType=exchange_cloning&cloningStatus=cloning_in_progress', ton: 'ambre', icon: 'hourglass_top', texte: `${a.cloningLong} ${pluriel(a.cloningLong, 'clonage', 'clonages')} en cours depuis plus de 5 j` },
    a.readyToShip > 0 && { href: '/admin/commandes?file=all&orderType=exchange_cloning&cloningStatus=cloning_done', ton: 'vert', icon: 'inventory_2', texte: `${a.readyToShip} ${pluriel(a.readyToShip, 'clonage terminé', 'clonages terminés')} à expédier` },
  ].filter(Boolean);
}

async function getAdminOrdersPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
    const period = typeof req.query.period === 'string' ? req.query.period.trim() : '';
    const sourceFilter = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const utmCampaignFilter = typeof req.query.utmCampaign === 'string' ? req.query.utmCampaign.trim() : '';
    const utmSourceFilter = typeof req.query.utmSource === 'string' ? req.query.utmSource.trim() : '';
    const orderTypeFilter = typeof req.query.orderType === 'string' ? req.query.orderType.trim() : '';
    const cloningStatusFilter = typeof req.query.cloningStatus === 'string' ? req.query.cloningStatus.trim() : '';
    const returnFilter = typeof req.query.returnFilter === 'string' ? req.query.returnFilter.trim() : '';
    const productFilter = typeof req.query.product === 'string' ? req.query.product.trim() : '';
    const categoryFilter = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const sourcingFilter = typeof req.query.sourcing === 'string' ? req.query.sourcing.trim() : '';
    const sortFieldRaw = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
    const sortOrderRaw = typeof req.query.order === 'string' ? req.query.order.trim() : '';
    const allowedOrderSortFields = new Set(['date', 'total', 'status', 'urgency']);
    const activeSortField = allowedOrderSortFields.has(sortFieldRaw) ? sortFieldRaw : 'date';
    const activeSortDir = sortOrderRaw === 'asc' ? 1 : -1;
    const orderSortFieldMap = { date: 'createdAt', total: 'totalCents', status: 'status' };
    const isUrgencySort = activeSortField === 'urgency';
    const mongoOrderSort = isUrgencySort ? { createdAt: -1 } : { [orderSortFieldMap[activeSortField]]: activeSortDir };
    const limitRaw = typeof req.query.limit === 'string' ? req.query.limit.trim() : '';
    const requestedLimit = Number.parseInt(limitRaw || '20', 10) || 20;
    const allowedOrderLimits = new Set([20, 50, 100]);
    const perPage = allowedOrderLimits.has(requestedLimit) ? requestedLimit : 20;
    const rawPage = typeof req.query.page !== 'undefined' ? String(req.query.page) : '';
    const requestedPage = Math.max(1, Number.parseInt(rawPage, 10) || 1);

    /* Vue active : 'active' (défaut), 'archived' (archivées), 'trash' (corbeille) */
    const viewRaw = typeof req.query.view === 'string' ? req.query.view.trim() : '';
    const view = ['archived', 'trash'].includes(viewRaw) ? viewRaw : 'active';

    /* File de traitement (« qu'est-ce que je traite maintenant ? »). Sans file
       demandée, la page s'ouvre sur « Toutes » (choix de Killian, 16/09/2026) ;
       les autres files restent à un clic. */
    const maintenant = new Date();
    const fileDemandee = typeof req.query.file === 'string' ? req.query.file.trim() : '';
    const vueFiles = view === 'active' && status !== 'draft';
    const file = vueFiles && commandesFiles.IDS_FILES.includes(fileDemandee) ? fileDemandee : 'all';

    /* Count drafts for the tab badge */
    let draftsCount = 0;
    let archivedCount = 0;
    let trashCount = 0;

    if (!dbConnected) {
      return res.render('admin/orders', {
        title: 'Admin - Commandes',
        dbConnected,
        orders: [],
        draftsCount: 0,
        archivedCount: 0,
        trashCount: 0,
        view,
        vueFiles: false,
        fileActive: 'all',
        filesCommandes: [],
        resumeFiles: '',
        autresSuivis: [],
        productCategories: [],
        filters: { q, status, type, period, source: sourceFilter, orderType: orderTypeFilter, cloningStatus: cloningStatusFilter, returnFilter, product: productFilter, category: categoryFilter },
        pagination: { page: 1, perPage, totalItems: 0, totalPages: 1, from: 0, to: 0, hasPrev: false, hasNext: false, prevPage: 1, nextPage: 1 },
      });
    }

    draftsCount = await Order.countDocuments({ status: 'draft', archived: { $ne: true }, deletedAt: null });
    archivedCount = await Order.countDocuments({ archived: true, deletedAt: null });
    trashCount = await Order.countDocuments({ deletedAt: { $ne: null } });

    // Compute alerts for the banner
    let orderAlerts = { overdueReturns: 0, failedClonings: 0, pieceWaiting: 0, cloningLong: 0, readyToShip: 0 };
    try {
      orderAlerts = await computeOrderAlerts();
    } catch (_) { /* ignore */ }

    const filesEtat = vueFiles ? await chargerFilesCommandes(maintenant) : null;

    const query = {};

    /* ── Filtre archive/corbeille selon la vue ── */
    if (view === 'trash') {
      query.deletedAt = { $ne: null };
    } else if (view === 'archived') {
      query.archived = true;
      query.deletedAt = null;
    } else {
      query.archived = { $ne: true };
      query.deletedAt = null;
    }

    const allowedStatus = new Set(getOrderStatusOptionsWithDraft().map((o) => o.key));
    if (status === 'draft') {
      query.status = 'draft';
    } else if (status && allowedStatus.has(status)) {
      query.status = status;
    } else {
      /* By default, exclude drafts and refunded */
      query.status = { $nin: ['draft'] };
    }

    if (type === 'pro' || type === 'particulier') {
      query.accountType = type;
    }

    if (period) {
      const today = new Date();
      const start = new Date(today);
      if (period === '7d') start.setDate(start.getDate() - 7);
      if (period === '30d') start.setDate(start.getDate() - 30);
      if (period === '90d') start.setDate(start.getDate() - 90);
      if (period === '365d') start.setDate(start.getDate() - 365);
      if (['7d', '30d', '90d', '365d'].includes(period)) {
        query.createdAt = { $gte: start };
      }
    }

    const allowedSourceFilters = new Set(['website', 'phone', 'email', 'whatsapp', 'leboncoin', 'marketplace', 'salon', 'manual', 'other']);
    if (sourceFilter && allowedSourceFilters.has(sourceFilter)) {
      query['source.channel'] = sourceFilter;
    }

    const allowedOrderTypes = new Set(['standard', 'exchange', 'exchange_cloning', 'standalone_cloning']);
    if (orderTypeFilter && allowedOrderTypes.has(orderTypeFilter)) {
      query.orderType = orderTypeFilter;
    }

    const allowedCloningStatuses = new Set(['pending_label', 'label_sent', 'client_piece_in_transit', 'client_piece_received', 'cloning_in_progress', 'cloning_done', 'cloning_failed']);
    if (cloningStatusFilter && allowedCloningStatuses.has(cloningStatusFilter)) {
      query.cloningStatus = cloningStatusFilter;
    }

    if (returnFilter === 'pending') {
      query.returnStatus = 'pending';
    } else if (returnFilter === 'overdue') {
      query.returnStatus = 'overdue';
    }
    if (returnFilter === 'pending' || returnFilter === 'overdue') {
      Object.assign(query, require('../services/retourConsigne').SAUF_CONSIGNE_TOUTE_RECUE);
    }

    /* ── Filtre approvisionnement pièce ── */
    // Le sourcing ne concerne que l'avant-expédition → on restreint aux statuts
    // pré-expédition (sauf si l'utilisateur a choisi un statut explicite), pour
    // que le filtre corresponde EXACTEMENT aux compteurs cliquables.
    if (['a_verifier', 'a_commander', 'commandee', 'en_stock', 'overdue'].includes(sourcingFilter) && !status) {
      query.status = { $in: sourcingStatus.PRESHIP_STATUSES };
    }
    if (sourcingFilter === 'a_verifier') {
      // « à vérifier » inclut les commandes antérieures sans champ sourcing.
      query.$and = (query.$and || []).concat([
        { $or: [{ 'sourcing.status': 'a_verifier' }, { 'sourcing.status': null }, { 'sourcing.status': { $exists: false } }] },
      ]);
    } else if (['a_commander', 'commandee', 'en_stock'].includes(sourcingFilter)) {
      query['sourcing.status'] = sourcingFilter;
    } else if (sourcingFilter === 'overdue') {
      query['sourcing.status'] = 'commandee';
      query['sourcing.orderedAt'] = { $ne: null };
      query['sourcing.expectedDays'] = { $gt: 0 };
      query.$expr = { $lt: [{ $add: ['$sourcing.orderedAt', { $multiply: ['$sourcing.expectedDays', 86400000] }] }, new Date()] };
    }

    if (q) {
      const rx = new RegExp(escapeRegExp(q), 'i');
      const userMatches = await User.find({
        $or: [{ email: rx }, { firstName: rx }, { lastName: rx }, { companyName: rx }],
      })
        .select('_id')
        .limit(50)
        .lean();

      const userIds = userMatches
        .map((u) => (u && u._id ? u._id : null))
        .filter(Boolean);

      /* Le champ promet « n° commande, client, réf OE, n° de suivi » : la
         recherche serveur (Entrée) doit trouver les mêmes choses que le filtre
         immédiat de la liste — avant, un numéro de suivi ou une référence de
         pièce ne renvoyait rien. */
      query.$or = [
        { number: rx },
        { 'invoice.number': rx },
        { 'items.sku': rx },
        { 'items.name': rx },
        { 'shipments.trackingNumber': rx },
        { 'shippingAddress.fullName': rx },
        { 'shippingAddress.phone': rx },
      ];
      if (userIds.length) {
        query.$or.push({ userId: { $in: userIds } });
      }
    }

    // Filtres produit : nom de produit (items.name) + catégorie (via items.productId).
    // Ajoutés en $and pour ne pas écraser le $or de la recherche `q`.
    const productAndClauses = [];
    if (productFilter) {
      productAndClauses.push({ 'items.name': new RegExp(escapeRegExp(productFilter), 'i') });
    }
    if (categoryFilter) {
      const ProductModel = require('../models/Product');
      const catProductIds = await ProductModel.find({ category: categoryFilter }).distinct('_id');
      // Aucun produit dans la catégorie → match impossible (0 résultat propre).
      productAndClauses.push({ 'items.productId': { $in: catProductIds.length ? catProductIds : [new mongoose.Types.ObjectId()] } });
    }
    if (productAndClauses.length) {
      query.$and = (query.$and || []).concat(productAndClauses);
    }

    // Filtres marketing : utmCampaign / utmSource — match firstTouch OU lastTouch.
    // On utilise $and pour ne pas écraser le $or de la recherche `q`.
    const attributionAndClauses = [];
    if (utmCampaignFilter) {
      attributionAndClauses.push({
        $or: [
          { 'attribution.firstTouch.utmCampaign': utmCampaignFilter },
          { 'attribution.lastTouch.utmCampaign': utmCampaignFilter },
        ],
      });
    }
    if (utmSourceFilter) {
      const srcLower = utmSourceFilter.toLowerCase();
      attributionAndClauses.push({
        $or: [
          { 'attribution.firstTouch.utmSource': srcLower },
          { 'attribution.lastTouch.utmSource': srcLower },
        ],
      });
    }
    if (attributionAndClauses.length) {
      query.$and = (query.$and || []).concat(attributionAndClauses);
    }

    /* Une file est courte (moins de 10 commandes par jour) : tout sur une page,
       la plus ancienne en premier — c'est la plus en retard. Plafond de
       sécurité à 300 lignes. */
    const enFile = vueFiles && file !== 'all';
    if (enFile) query._id = { $in: filesEtat.idsParFile[file] };
    const parPage = enFile ? 300 : perPage;

    const totalItems = await Order.countDocuments(query);
    const totalPages = Math.max(1, Math.ceil(totalItems / parPage));
    const page = enFile ? 1 : Math.min(requestedPage, totalPages);
    const skip = (page - 1) * parPage;

    const orders = await Order.find(query)
      .sort(enFile ? { createdAt: 1 } : mongoOrderSort)
      .skip(skip)
      .limit(parPage)
      .lean();

    const userIds = orders
      .map((o) => (o && o.userId ? String(o.userId) : null))
      .filter(Boolean)
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    const users = await User.find({ _id: { $in: userIds } })
      .select('_id accountType firstName lastName email companyName phone')
      .lean();
    const userMap = new Map(users.map((u) => [String(u._id), u]));

    // Aggregate note counts per order
    const orderOids = orders.map((o) => o._id).filter(Boolean);
    let noteMap = new Map();
    if (orderOids.length) {
      try {
        const noteAgg = await InternalNote.aggregate([
          { $match: { entityType: 'order', entityId: { $in: orderOids } } },
          { $sort: { createdAt: -1 } },
          {
            $group: {
              _id: '$entityId',
              count: { $sum: 1 },
              hasImportant: { $max: { $cond: ['$isImportant', true, false] } },
              lastContent: { $first: '$content' },
              lastAuthor: { $first: '$authorName' },
              lastDate: { $first: '$createdAt' },
            },
          },
        ]);
        for (const n of noteAgg) {
          noteMap.set(String(n._id), n);
        }
      } catch (_) { /* ignore */ }
    }

    const viewOrders = orders.map((o) => construireLigneCommande(o, { userMap, noteMap, maintenant }));
    /* Dans une file : les plus en retard d'abord (tri stable : à retard égal,
       la plus ancienne reste devant). */
    if (enFile) viewOrders.sort((a, b) => (b.retard.jours - a.retard.jours));

    // Urgency sort (client-side reorder after DB fetch)
    if (isUrgencySort) {
      const urgencyScore = (o) => {
        if (o.returnStatus === 'overdue') return 0;
        if ((o.orderType === 'exchange_cloning' || o.orderType === 'standalone_cloning') && (o.cloningStatus === 'pending_label' || o.cloningStatus === 'label_sent' || o.cloningStatus === 'client_piece_in_transit')) return 1;
        if ((o.orderType === 'exchange_cloning' || o.orderType === 'standalone_cloning') && o.cloningStatus === 'cloning_in_progress') return 2;
        if (o.statusBadge && o.statusBadge.label === 'En attente paiement') return 3;
        return 4;
      };
      viewOrders.sort((a, b) => urgencyScore(a) - urgencyScore(b));
    }

    const pagination = {
      page,
      perPage: parPage,
      totalItems,
      totalPages,
      from: totalItems ? skip + 1 : 0,
      to: totalItems ? skip + orders.length : 0,
      hasPrev: page > 1,
      hasNext: page < totalPages,
      prevPage: Math.max(1, page - 1),
      nextPage: Math.min(totalPages, page + 1),
    };

    const productCategories = (await require('../models/Product').distinct('category'))
      .filter(Boolean)
      .sort((a, b) => String(a).localeCompare(String(b), 'fr'));

    return res.render('admin/orders', {
      title: 'Admin - Commandes',
      dbConnected,
      orders: viewOrders,
      draftsCount,
      archivedCount,
      trashCount,
      view,
      orderAlerts,
      vueFiles,
      fileActive: file,
      filesCommandes: commandesFiles.FILES.map((f) => ({
        ...f,
        total: filesEtat ? filesEtat.compteurs[f.id].total : 0,
        enRetard: filesEtat ? filesEtat.compteurs[f.id].enRetard : 0,
      })),
      resumeFiles: filesEtat ? filesEtat.resume : '',
      autresSuivis: autresSuivisCommandes(orderAlerts),
      productCategories,
      sourcingOptions: sourcingStatus.options(),
      filters: { q, status, type, period, source: sourceFilter, utmCampaign: utmCampaignFilter, utmSource: utmSourceFilter, orderType: orderTypeFilter, cloningStatus: cloningStatusFilter, returnFilter, product: productFilter, category: categoryFilter, sourcing: sourcingFilter, sort: activeSortField, order: activeSortDir === 1 ? 'asc' : 'desc', limit: perPage, file },
      pagination,
    });
  } catch (err) {
    return next(err);
  }
}

/* ─── Actions en un clic de la liste des commandes ─────────────────────────── */

/** Recharge UNE commande sous forme de ligne de liste (avec son panneau). */
async function chargerLigneCommande(orderId, maintenant = new Date()) {
  const o = await Order.findById(orderId).lean();
  if (!o) return null;
  const user = o.userId && mongoose.Types.ObjectId.isValid(String(o.userId))
    ? await User.findById(o.userId).select('_id accountType firstName lastName email companyName phone').lean()
    : null;
  const userMap = new Map(user ? [[String(user._id), user]] : []);
  const noteMap = new Map();
  try {
    const [n] = await InternalNote.aggregate([
      { $match: { entityType: 'order', entityId: o._id } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$entityId', count: { $sum: 1 }, hasImportant: { $max: { $cond: ['$isImportant', true, false] } }, lastContent: { $first: '$content' }, lastAuthor: { $first: '$authorName' }, lastDate: { $first: '$createdAt' } } },
    ]);
    if (n) noteMap.set(String(n._id), n);
  } catch (_) { /* les notes ne bloquent pas la ligne */ }
  return construireLigneCommande(o, { userMap, noteMap, maintenant });
}

/** HTML d'une ligne, par le même partiel que la page. */
function rendreLigneCommande(res, ligne, { fileActive = 'all' } = {}) {
  return new Promise((resolve, reject) => {
    res.render('admin/partials/commande-ligne', { o: ligne, contexteListe: { vue: 'active', fileActive } }, (err, html) => (err ? reject(err) : resolve(html)));
  });
}

function nomAdminPourAppro(req) {
  return (req.session && req.session.admin && (req.session.admin.displayName || req.session.admin.email)) || 'Admin';
}

/**
 * POST /admin/commandes/:orderId/avancer — { action, attendu: { status, appro }, file }
 *
 * Applique l'action suivante d'une commande depuis la liste. La page attend
 * 6 secondes (bouton « Annuler ») AVANT d'appeler cet endpoint : c'est ce
 * délai, et non un retour arrière après coup, qui rend l'action annulable —
 * un e-mail parti au client ne se rattrape pas.
 *
 * Garde-fous :
 *   409 — la commande a changé entre-temps (deux personnes sur la même file) ;
 *   422 — l'action ne s'applique pas à son étape : « expédiée » sans numéro de
 *         suivi (le client recevrait un suivi vide), « terminer » alors que
 *         l'ancienne pièce n'est pas revenue.
 */
async function postAdminAvancerCommande(req, res) {
  try {
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ ok: false, error: 'Base indisponible.' });
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });

    const b = req.body || {};
    const actionId = typeof b.action === 'string' ? b.action.trim() : '';
    const fileActive = commandesFiles.IDS_FILES.includes(b.file) ? b.file : 'all';
    if (!commandesFiles.IDS_ACTIONS.includes(actionId)) return res.status(400).json({ ok: false, error: 'Action inconnue.' });

    const maintenant = new Date();
    const order = await Order.findById(orderId)
      .select('_id number status orderType sourcing shipments.label shipments.trackingNumber returnStatus cloningStatus deletedAt archived consigne.lines.receivedAt')
      .lean();
    if (!order || order.deletedAt) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });

    const etat = { status: order.status, appro: commandesFiles.approEffectif(order) };
    const attendu = b.attendu && typeof b.attendu === 'object' ? b.attendu : {};
    if (attendu.status !== etat.status || attendu.appro !== etat.appro) {
      const ligne = await chargerLigneCommande(orderId, maintenant);
      return res.status(409).json({
        ok: false,
        code: 'etat_change',
        error: `${order.number} a changé entre-temps : la ligne est à jour.`,
        ligne: { html: await rendreLigneCommande(res, ligne, { fileActive }), files: ligne.files },
      });
    }

    if (!commandesFiles.actionsPossibles(order).includes(actionId)) {
      const suivante = commandesFiles.actionSuivante(order);
      const besoin = suivante && suivante.besoin;
      if (actionId === 'expediee' && besoin === 'suivi') {
        return res.status(422).json({ ok: false, code: 'suivi_manquant', error: `${order.number} — renseigne le numéro de suivi avant de passer en expédiée` });
      }
      if (actionId === 'terminer' && besoin === 'retour') {
        return res.status(422).json({ ok: false, code: 'retour_attendu', error: `${order.number} — l’ancienne pièce n’est pas revenue : le dossier reste ouvert` });
      }
      return res.status(422).json({ ok: false, code: 'action_impossible', error: `${order.number} — cette action ne correspond pas à son étape` });
    }

    const apres = commandesFiles.etatApres(order, actionId);
    if (['en_stock', 'a_commander', 'commandee', 'recue'].includes(actionId)) {
      await appliquerApproCommande(orderId, apres.sourcingStatus, { adminName: nomAdminPourAppro(req) });
    }
    if (apres.status !== order.status) {
      const changedBy = req.session && req.session.admin && req.session.admin.email ? String(req.session.admin.email) : 'admin';
      /* Passer « En préparation » depuis la liste n'écrit pas au client (voir
         appliquerStatutCommande). La livraison, elle, le prévient toujours. */
      await appliquerStatutCommande(orderId, apres.status, { changedBy, notifierClient: apres.status !== 'processing' });
    }

    const [ligne, filesEtat] = await Promise.all([chargerLigneCommande(orderId, maintenant), chargerFilesCommandes(maintenant)]);
    return res.json({
      ok: true,
      message: `${order.number} → ${commandesFiles.ACTIONS[actionId].message}`,
      ligne: { html: await rendreLigneCommande(res, ligne, { fileActive }), files: ligne.files },
      compteurs: filesEtat.compteurs,
      resume: filesEtat.resume,
    });
  } catch (err) {
    console.error('[admin] postAdminAvancerCommande:', err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur : rien n’a été modifié ou la modification est partielle, recharge la page.' });
  }
}

/**
 * GET /admin/commandes/:orderId/ligne?file=… — la ligne à jour (HTML + files)
 * et les compteurs, après une modification faite depuis le panneau latéral
 * (appro, étiquette, suivi).
 */
async function getAdminOrderRow(req, res) {
  try {
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ ok: false, error: 'Base indisponible.' });
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    const fileActive = commandesFiles.IDS_FILES.includes(req.query.file) ? req.query.file : 'all';
    const maintenant = new Date();
    const [ligne, filesEtat] = await Promise.all([chargerLigneCommande(orderId, maintenant), chargerFilesCommandes(maintenant)]);
    if (!ligne) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    return res.json({
      ok: true,
      ligne: { html: await rendreLigneCommande(res, ligne, { fileActive }), files: ligne.files },
      compteurs: filesEtat.compteurs,
      resume: filesEtat.resume,
    });
  } catch (err) {
    console.error('[admin] getAdminOrderRow:', err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur.' });
  }
}

/**
 * POST /admin/commandes/:orderId/livraison-prevue — { date: 'AAAA-MM-JJ' | '', file }
 *
 * Date de livraison ANNONCÉE AU CLIENT. Chaque date nouvelle part au client
 * par e-mail ; la même date enregistrée deux fois n'écrit pas deux fois
 * (notifications.deliveryEstimateSentFor). Une date vide retire la date, sans
 * rien envoyer.
 *
 * L'envoi est RÉSERVÉ avant d'appeler le fournisseur d'e-mails : un double
 * clic, ou deux personnes sur la même commande, n'envoient qu'un e-mail. Si
 * l'envoi échoue, la réservation est rendue, pour qu'un nouvel essai reparte.
 */
async function postAdminDeliveryEstimate(req, res) {
  try {
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ ok: false, error: 'Base indisponible.' });
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });

    const b = req.body || {};
    const fileActive = commandesFiles.IDS_FILES.includes(b.file) ? b.file : 'all';
    const date = typeof b.date === 'string' ? b.date.trim() : '';
    const maintenant = new Date();
    const aujourdhui = dateSaisie(maintenant);

    if (date) {
      const jour = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T12:00:00Z`) : null;
      if (!jour || Number.isNaN(jour.getTime()) || jour.toISOString().slice(0, 10) !== date) {
        return res.status(400).json({ ok: false, error: 'Date invalide.' });
      }
      if (date < aujourdhui) return res.status(400).json({ ok: false, error: 'Cette date est déjà passée.' });
      if (jour.getTime() - maintenant.getTime() > 366 * 86400000) return res.status(400).json({ ok: false, error: 'Date à plus d’un an : vérifie l’année.' });
    }

    const order = await Order.findById(orderId)
      .select('_id number status userId lang items deletedAt deliveryEstimate notifications.deliveryEstimateSentFor')
      .lean();
    if (!order || order.deletedAt) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    if (!LIVRAISON_ANNONCABLE(order.status)) {
      return res.status(422).json({ ok: false, code: 'statut', error: `${order.number} — commande ${getOrderStatusBadge(order.status).label.toLowerCase()} : plus de date de livraison à annoncer.` });
    }

    const adminName = nomAdminPourAppro(req);
    await Order.updateOne({ _id: order._id }, {
      $set: {
        'deliveryEstimate.date': date ? new Date(`${date}T12:00:00Z`) : null,
        'deliveryEstimate.updatedAt': maintenant,
        'deliveryEstimate.updatedBy': adminName,
      },
    });

    const dejaAnnoncee = String((order.notifications && order.notifications.deliveryEstimateSentFor) || '');
    let email = { envoye: false, raison: date ? 'meme_date' : 'date_retiree' };
    if (date && date !== dejaAnnoncee) {
      const reserve = await Order.findOneAndUpdate(
        { _id: order._id, 'notifications.deliveryEstimateSentFor': dejaAnnoncee ? dejaAnnoncee : { $in: ['', null] } },
        { $set: { 'notifications.deliveryEstimateSentFor': date } },
        { projection: { _id: 1 } },
      ).lean();
      const rendre = () => Order.updateOne(
        { _id: order._id, 'notifications.deliveryEstimateSentFor': date },
        { $set: { 'notifications.deliveryEstimateSentFor': dejaAnnoncee } },
      );

      if (!reserve) {
        email = { envoye: false, raison: 'en_cours' };
      } else {
        const user = order.userId && mongoose.Types.ObjectId.isValid(String(order.userId))
          ? await User.findById(order.userId).select('_id email firstName lang').lean()
          : null;
        if (!user || !user.email) {
          await rendre();
          email = { envoye: false, raison: 'sans_email' };
        } else {
          let sent = null;
          try {
            sent = await emailService.sendDeliveryEstimateEmail({ order, user, date, changement: Boolean(dejaAnnoncee) });
          } catch (err) {
            sent = { ok: false, reason: err && err.message ? err.message : 'exception' };
          }
          await emailService.logEmailSent({ orderId: order._id, emailType: 'delivery_estimate', recipientEmail: user.email, result: sent });
          if (sent && sent.ok) {
            await Order.updateOne({ _id: order._id }, { $set: { 'notifications.deliveryEstimateSentAt': new Date() } });
            email = { envoye: true, destinataire: user.email, changement: Boolean(dejaAnnoncee) };
          } else {
            await rendre();
            email = { envoye: false, raison: (sent && sent.reason) || 'echec' };
          }
        }
      }
    }

    const [ligne, filesEtat] = await Promise.all([chargerLigneCommande(orderId, maintenant), chargerFilesCommandes(maintenant)]);
    return res.json({
      ok: true,
      date,
      email,
      ligne: { html: await rendreLigneCommande(res, ligne, { fileActive }), files: ligne.files },
      compteurs: filesEtat.compteurs,
      resume: filesEtat.resume,
    });
  } catch (err) {
    console.error('[admin] postAdminDeliveryEstimate:', err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur : recharge la page avant de réessayer.' });
  }
}

/**
 * POST /admin/commandes/corbeille-multi — { orderIds: [] }
 *
 * La suppression groupée de la liste met à la CORBEILLE (restaurable 30 jours),
 * comme la suppression unitaire. L'ancien bouton faisait un deleteMany
 * définitif, y compris sur des commandes payées — que la loi oblige à garder.
 */
async function postAdminBulkTrashOrders(req, res) {
  try {
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ ok: false, error: 'Base indisponible.' });
    const brut = req.body && req.body.orderIds;
    const ids = Array.from(new Set((Array.isArray(brut) ? brut : (brut ? [brut] : []))
      .map((v) => String(v).trim())
      .filter((v) => mongoose.Types.ObjectId.isValid(v))));
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Aucune commande sélectionnée.' });

    const resultat = await Order.updateMany(
      { _id: { $in: ids }, deletedAt: null },
      { $set: { deletedAt: new Date(), deletedBy: getAdminActorLabel(req), deleteReason: 'Mise à la corbeille depuis la liste', archived: false, archivedAt: null } }
    );
    const n = resultat && Number.isFinite(resultat.modifiedCount) ? resultat.modifiedCount : 0;
    const filesEtat = await chargerFilesCommandes();
    return res.json({
      ok: true,
      message: `${n} commande${n > 1 ? 's' : ''} mise${n > 1 ? 's' : ''} à la corbeille (restaurable${n > 1 ? 's' : ''} 30 jours)`,
      ids,
      compteurs: filesEtat.compteurs,
      resume: filesEtat.resume,
    });
  } catch (err) {
    console.error('[admin] postAdminBulkTrashOrders:', err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur.' });
  }
}

/**
 * GET /admin/commandes/etiquettes.pdf?ids=a,b,c — les étiquettes d'envoi des
 * commandes choisies, réunies dans UN PDF à imprimer d'un coup (le navigateur
 * bloque l'ouverture de plusieurs fenêtres). Même source que le bouton
 * « imprimer » d'une ligne : dernière étiquette d'envoi jointe, sinon document
 * du dernier envoi.
 */
async function getAdminOrdersLabelsPdf(req, res) {
  try {
    if (mongoose.connection.readyState !== 1) return res.status(503).send('Base indisponible.');
    const ids = String(req.query.ids || '').split(',').map((v) => v.trim())
      .filter((v) => mongoose.Types.ObjectId.isValid(v)).slice(0, 100);
    if (!ids.length) return res.status(400).send('Aucune commande.');

    const commandes = await Order.collection.find(
      { _id: { $in: ids.map((v) => new mongoose.Types.ObjectId(v)) } },
      { projection: { number: 1, documents: 1, shipments: 1 } }
    ).toArray();
    const parId = new Map(commandes.map((c) => [String(c._id), c]));

    const { PDFDocument } = require('pdf-lib');
    const fusion = await PDFDocument.create();
    const sansEtiquette = [];
    const enBuffer = (d) => (d && d.fileData ? Buffer.from(d.fileData.buffer || d.fileData) : null);

    for (const id of ids) {
      const c = parId.get(id);
      if (!c) continue;
      const etiquettes = (c.documents || []).filter((d) => d && d.docType === 'etiquette_envoi');
      let fichier = etiquettes.length ? enBuffer(etiquettes[etiquettes.length - 1]) : null;
      if (!fichier) {
        const envois = (c.shipments || []).filter((sh) => sh && sh.document && (sh.label === 'Envoi' || sh.label === 'Envoi partiel'));
        fichier = envois.length ? enBuffer(envois[envois.length - 1].document) : null;
      }
      if (!fichier) { sansEtiquette.push(c.number); continue; }
      try {
        const source = await PDFDocument.load(fichier, { ignoreEncryption: true });
        const pages = await fusion.copyPages(source, source.getPageIndices());
        pages.forEach((pg) => fusion.addPage(pg));
      } catch (_) {
        sansEtiquette.push(c.number);
      }
    }

    if (!fusion.getPageCount()) return res.status(404).send(`Aucune étiquette PDF jointe (${sansEtiquette.join(', ') || 'sélection'}).`);
    if (sansEtiquette.length) res.setHeader('X-Sans-Etiquette', encodeURIComponent(sansEtiquette.join(',')));
    const octets = await fusion.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="etiquettes.pdf"');
    return res.send(Buffer.from(octets));
  } catch (err) {
    console.error('[admin] getAdminOrdersLabelsPdf:', err && err.message ? err.message : err);
    return res.status(500).send('Erreur lors de la préparation des étiquettes.');
  }
}

async function getAdminOrderDetailPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId } = req.params;

    if (!dbConnected) {
      return res.status(503).render('admin/order', {
        title: 'Admin - Commande',
        dbConnected,
        errorMessage: "La base de données n'est pas disponible.",
        successMessage: null,
        order: null,
        statusOptions: getOrderStatusOptions(),
      });
    }

    /* La fiche accepte AUSSI un numéro de commande (« CP2026-000446 »), pas
       seulement un ObjectId, et redirige vers l'URL canonique.

       Plusieurs écrans ne disposent que du numéro — l'encart « Commande liée »
       d'un ticket SAV, l'en-tête du ticket, la fiche imprimable — et
       fabriquaient des liens qui tombaient tous en 404. Corriger chaque appel
       aurait demandé de faire remonter l'identifiant jusqu'à eux ; l'accepter
       ici règle le cas une fois pour toutes, y compris pour un numéro tapé à
       la main dans la barre d'adresse.

       Aucune ambiguïté possible : un numéro de commande ne ressemble jamais à
       un ObjectId (24 caractères hexadécimaux). */
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      const parNumero = await Order.findOne({ number: String(orderId).trim() }).select('_id').lean();
      if (parNumero) return res.redirect(302, '/admin/commandes/' + parNumero._id);
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const errorMessage = req.session.adminOrderError || null;
    const successMessage = req.session.adminOrderSuccess || null;
    delete req.session.adminOrderError;
    delete req.session.adminOrderSuccess;

    const orderDoc = await Order.findById(orderId).lean();
    if (!orderDoc) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const user = orderDoc.userId
      ? await User.findById(orderDoc.userId)
          .select('_id accountType firstName lastName email companyName smsOptIn smsOptInAt')
          .lean()
      : null;

    let createdByAdmin = null;
    if (orderDoc.isManual && orderDoc.createdBy) {
      createdByAdmin = await AdminUser.findById(orderDoc.createdBy).select('firstName lastName').lean();
    }

    const customer = user
      ? user.accountType === 'pro'
        ? user.companyName || `${user.firstName} ${user.lastName}`
        : `${user.firstName} ${user.lastName}`
      : orderDoc.accountType === 'pro'
        ? 'Client Pro'
        : 'Client';

    const fallbackItemsSubtotalCents = Array.isArray(orderDoc.items)
      ? orderDoc.items.reduce((sum, it) => sum + (Number(it && it.lineTotalCents) || 0), 0)
      : 0;

    /* Le modèle met 0 par défaut : une commande qui n'a pas ce champ (synchronisée,
       ancienne…) affichait « Sous-total articles 0,00 € ». 0 + des lignes payantes
       = champ absent → on recalcule depuis les lignes. */
    const itemsSubtotalCents = Number.isFinite(orderDoc.itemsSubtotalCents)
      && (orderDoc.itemsSubtotalCents > 0 || fallbackItemsSubtotalCents === 0)
      ? orderDoc.itemsSubtotalCents
      : fallbackItemsSubtotalCents;

    const clientDiscountPercent = Number.isFinite(orderDoc.clientDiscountPercent)
      ? orderDoc.clientDiscountPercent
      : 0;

    const clientDiscountCents = Number.isFinite(orderDoc.clientDiscountCents)
      ? orderDoc.clientDiscountCents
      : 0;

    const promoCode = typeof orderDoc.promoCode === 'string' ? orderDoc.promoCode : '';

    const promoDiscountCents = Number.isFinite(orderDoc.promoDiscountCents)
      ? orderDoc.promoDiscountCents
      : 0;

    const itemsTotalAfterDiscountCents = Number.isFinite(orderDoc.itemsTotalAfterDiscountCents)
      && (orderDoc.itemsTotalAfterDiscountCents > 0 || itemsSubtotalCents === 0)
      ? orderDoc.itemsTotalAfterDiscountCents
      : Math.max(0, itemsSubtotalCents - clientDiscountCents - promoDiscountCents);

    const shippingCostCents = Number(orderDoc.shippingCostCents) || 0;
    const totalCents = Number.isFinite(orderDoc.totalCents)
      ? orderDoc.totalCents
      : itemsTotalAfterDiscountCents + shippingCostCents;

    const htCents = Math.round(totalCents / 1.2);
    const vatCents = Math.max(0, totalCents - htCents);

    const statusHistory = Array.isArray(orderDoc.statusHistory)
      ? orderDoc.statusHistory
          .slice()
          .sort((a, b) => new Date(b.changedAt).getTime() - new Date(a.changedAt).getTime())
          .map((h) => ({
            statusKey: h.status,
            statusBadge: getOrderStatusBadge(h.status),
            changedAt: formatDateTimeFR(h.changedAt),
            changedBy: h.changedBy || '—',
          }))
      : [];

    const shipments = Array.isArray(orderDoc.shipments)
      ? orderDoc.shipments
          .filter(Boolean)
          .slice()
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
          .map((s) => ({
            id: String(s._id),
            label: s.label || '',
            carrier: s.carrier || '',
            trackingNumber: s.trackingNumber,
            note: s.note || '',
            document: s.document ? {
              originalName: s.document.originalName || 'document.pdf',
              stamped: !!s.document.stamped,
              sizeBytes: s.document.sizeBytes || 0,
              uploadedAt: s.document.uploadedAt ? formatDateTimeFR(s.document.uploadedAt) : '',
            } : null,
            createdAt: formatDateTimeFR(s.createdAt),
            createdBy: s.createdBy || '',
          }))
      : [];

    const orderDocuments = Array.isArray(orderDoc.documents)
      ? orderDoc.documents
          .filter(Boolean)
          .map((d) => ({
            id: String(d._id),
            docType: d.docType || 'autre',
            originalName: d.originalName || 'document.pdf',
            stamped: !!d.stamped,
            sizeBytes: d.sizeBytes || 0,
            note: d.note || '',
            uploadedAt: d.uploadedAt ? formatDateTimeFR(d.uploadedAt) : '',
            uploadedByName: d.uploadedByName || '',
          }))
      : [];

    /* Collect all documents from shipments + direct uploads for the centralized section */
    const allDocuments = [];
    shipments.forEach((s) => {
      if (s.document) {
        allDocuments.push({
          source: 'shipment',
          shipmentId: s.id,
          label: s.label || 'Envoi',
          trackingNumber: s.trackingNumber || '',
          originalName: s.document.originalName,
          stamped: s.document.stamped,
          sizeBytes: s.document.sizeBytes,
          uploadedAt: s.document.uploadedAt || s.createdAt,
          uploadedBy: s.createdBy || '',
          viewUrl: `/admin/commandes/${String(orderDoc._id)}/suivi/${s.id}/document`,
          downloadUrl: `/admin/commandes/${String(orderDoc._id)}/suivi/${s.id}/document?action=download`,
        });
      }
    });
    orderDocuments.forEach((d) => {
      allDocuments.push({
        source: 'direct',
        docId: d.id,
        docType: d.docType,
        label: '',
        trackingNumber: '',
        originalName: d.originalName,
        stamped: d.stamped,
        sizeBytes: d.sizeBytes,
        note: d.note,
        uploadedAt: d.uploadedAt,
        uploadedBy: d.uploadedByName || '',
        viewUrl: `/admin/commandes/${String(orderDoc._id)}/documents/${d.id}/view`,
        downloadUrl: `/admin/commandes/${String(orderDoc._id)}/documents/${d.id}/download`,
        deleteUrl: `/admin/commandes/${String(orderDoc._id)}/documents/${d.id}/supprimer`,
      });
    });

    const items = Array.isArray(orderDoc.items)
      ? orderDoc.items.map((it) => ({
          name: it.name,
          sku: it.sku || '',
          optionsSummary: it && typeof it.optionsSummary === 'string' ? it.optionsSummary : '',
          quantity: it.quantity,
          unitPrice: formatEuro(it.unitPriceCents),
          lineTotal: formatEuro(it.lineTotalCents),
          imageUrl: null,
          inStock: null,
        }))
      : [];

    /* ── Remboursements & avoirs ─────────────────────────────────── */
    const refundsList = Array.isArray(orderDoc.refunds) ? orderDoc.refunds : [];
    const refundsTotalCents = refundsList.reduce((s, r) => s + (Number(r && r.amountCents) || 0), 0);
    const orderTotalCents = Number(orderDoc.totalCents) || 0;
    const refundableLeftCents = Math.max(0, orderTotalCents - refundsTotalCents);

    const viewRefunds = refundsList
      .slice()
      .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
      .map((r) => ({
        amount: formatEuro(r.amountCents || 0),
        method: r.method || 'manual',
        reason: r.reason || '',
        providerRefundId: r.providerRefundId || '',
        providerStatus: r.providerStatus || '',
        creditNoteNumber: r.creditNoteNumber || '',
        createdAt: r.createdAt ? formatDateTimeFR(r.createdAt) : '',
        createdBy: r.createdBy || '',
        notes: r.notes || '',
        creditNotePdfUrl: r.creditNoteNumber
          ? `/admin/commandes/${String(orderDoc._id)}/avoir/${encodeURIComponent(r.creditNoteNumber)}/pdf`
          : '',
      }));

    /* Avoirs émis SANS remboursement (remboursés autrement) : ils ne sont
       rattachés à aucune ligne de remboursement, donc affichés à part. */
    const creditNotesList = Array.isArray(orderDoc.creditNotes) ? orderDoc.creditNotes : [];
    const creditNotesTotalCents = creditNotesList.reduce((s, c) => s + (Number(c && c.totalCents) || 0), 0);
    const viewCreditNotesSeuls = creditNotesList
      .filter((c) => c && !Number.isInteger(c.refundIndex))
      .slice()
      .sort((a, b) => new Date(b.issuedAt || 0).getTime() - new Date(a.issuedAt || 0).getTime())
      .map((c) => ({
        number: c.number,
        amount: formatEuro(c.totalCents || 0),
        reason: c.reason || '',
        notes: c.notes || '',
        issuedAt: c.issuedAt ? formatDateTimeFR(c.issuedAt) : '',
        createdBy: c.createdBy || '',
        pdfUrl: `/admin/commandes/${String(orderDoc._id)}/avoir/${encodeURIComponent(c.number)}/pdf`,
      }));
    const avoirableLeftCents = Math.max(0, orderTotalCents - creditNotesTotalCents);

    const refundDefaultMethod = orderDoc.molliePaymentId && orderDoc.molliePaymentStatus === 'paid'
      ? 'mollie'
      : (orderDoc.scalapayOrderToken && (orderDoc.scalapayStatus === 'charged' || orderDoc.scalapayStatus === 'captured') ? 'scalapay' : 'manual');

    const consigneLines = orderDoc && orderDoc.consigne && Array.isArray(orderDoc.consigne.lines)
      ? orderDoc.consigne.lines
      : [];

    const now = new Date();
    const startToday = new Date(now);
    startToday.setHours(0, 0, 0, 0);

    const viewConsigneLines = consigneLines
      .filter(Boolean)
      .map((l) => {
        const qty = Number.isFinite(l.quantity) ? l.quantity : 1;
        const amountCents = Number.isFinite(l.amountCents) ? l.amountCents : 0;
        const totalLineCents = amountCents * qty;

        const dueAt = l.dueAt ? new Date(l.dueAt) : null;
        const receivedAt = l.receivedAt ? new Date(l.receivedAt) : null;

        let daysLeft = null;
        if (dueAt && !Number.isNaN(dueAt.getTime())) {
          const dueDay = new Date(dueAt);
          dueDay.setHours(0, 0, 0, 0);
          daysLeft = Math.ceil((dueDay.getTime() - startToday.getTime()) / (24 * 60 * 60 * 1000));
        }

        const isReceived = !!receivedAt;
        const isOverdue = !isReceived && daysLeft !== null && daysLeft < 0;
        const isPending = !isReceived;

        return {
          name: l.name || 'Produit',
          sku: l.sku || '',
          quantity: qty,
          amount: formatEuro(amountCents),
          amountCents,
          total: formatEuro(totalLineCents),
          totalCents: totalLineCents,
          startAt: l.startAt ? formatDateTimeFR(l.startAt) : '',
          dueAt: dueAt ? formatDateTimeFR(dueAt) : '',
          receivedAt: receivedAt ? formatDateTimeFR(receivedAt) : '',
          daysLeft,
          isReceived,
          isOverdue,
          isPending,
        };
      });

    const totalDueCents = viewConsigneLines
      .filter((l) => l && l.isOverdue)
      .reduce((sum, l) => sum + (Number(l.totalCents) || 0), 0);

    const totalAllCents = viewConsigneLines
      .reduce((sum, l) => sum + (Number(l.totalCents) || 0), 0);

    /* ── Consigne ENCAISSÉE à la commande (caution hors-TVA) ─────────
     * Pilote le bouton « Rembourser la consigne » (Phase 2, validation
     * manuelle au retour du core). */
    const consigneChargedCents = orderDoc.consigne && Number.isFinite(orderDoc.consigne.chargedTotalCents)
      ? orderDoc.consigne.chargedTotalCents
      : 0;
    const consigneRefundedCents = orderDoc.consigne && Number.isFinite(orderDoc.consigne.refundedTotalCents)
      ? orderDoc.consigne.refundedTotalCents
      : 0;
    const consigneRefundableCents = Math.max(0, consigneChargedCents - consigneRefundedCents);
    const consigneWasCharged = consigneChargedCents > 0;
    const consigneAllReceived = viewConsigneLines.length > 0 && viewConsigneLines.every((l) => l && l.isReceived);
    /* refundService ne gère que mollie/manuel pour la caution. */
    const consigneRefundMethod = orderDoc.molliePaymentId && orderDoc.molliePaymentStatus === 'paid' ? 'mollie' : 'manual';

    const consigne = {
      hasConsigne: viewConsigneLines.length > 0,
      hasPending: viewConsigneLines.some((l) => l && l.isPending),
      hasOverdue: viewConsigneLines.some((l) => l && l.isOverdue),
      lines: viewConsigneLines,
      totalDue: formatEuro(totalDueCents),
      totalDueCents,
      totalAll: formatEuro(totalAllCents),
      totalAllCents,
      /* Encaissement / remboursement de la caution */
      wasCharged: consigneWasCharged,
      chargedTotalCents: consigneChargedCents,
      chargedTotal: formatEuro(consigneChargedCents),
      refundedTotalCents: consigneRefundedCents,
      refundedTotal: formatEuro(consigneRefundedCents),
      refundableCents: consigneRefundableCents,
      refundable: formatEuro(consigneRefundableCents),
      canRefund: consigneWasCharged && consigneRefundableCents > 0,
      isRefunded: consigneWasCharged && consigneRefundableCents <= 0,
      allReceived: consigneAllReceived,
      refundMethod: consigneRefundMethod,
      refundedAt: orderDoc.consigne && orderDoc.consigne.refundedAt ? formatDateTimeFR(orderDoc.consigne.refundedAt) : '',
      refundProviderRefundId: orderDoc.consigne && orderDoc.consigne.refundProviderRefundId ? orderDoc.consigne.refundProviderRefundId : '',
    };

    const timelineSteps = buildTimelineSteps(orderDoc);

    // Récupère le sessionId du client lié à cette commande pour permettre
    // un drill vers /admin/visiteurs/:sessionId (parcours complet du client).
    let visitorSessionId = '';
    try {
      const AnalyticsEvent = require('../models/AnalyticsEvent');
      const evt = await AnalyticsEvent.findOne(
        { orderId: orderDoc._id, sessionId: { $ne: '' } },
        { sessionId: 1 }
      ).lean();
      if (evt && evt.sessionId) visitorSessionId = evt.sessionId;
    } catch (_) { /* non bloquant */ }

    /* Tickets SAV de cette commande. Best-effort : le rapprochement se fait
       sur le numéro, et un SAV illisible ne doit pas empêcher d'ouvrir la
       commande. */
    const savTickets = await savCommande.ticketsPourCommande(orderDoc.number);

    /* Ce que Google Ads a reçu pour cette vente (marge, correction, demande de
       devis d'origine) — voir googleAdsConversionSync. Best-effort. */
    let googleAdsVente = null;
    try {
      const g = orderDoc.googleAdsConversion;
      if (g && g.uploadedAt) {
        let dossier = '';
        if (g.leadId) {
          const AbandonedCart = require('../models/AbandonedCart');
          const l = await AbandonedCart.findById(g.leadId).select('requested.ref').lean();
          dossier = (l && l.requested && l.requested.ref) || '';
        }
        // La marge est un chiffre financier : même droit que le tableau de bord.
        const voitLaMarge = hasAbility(req.session.admin && req.session.admin.role, 'dashboard.financial');
        googleAdsVente = {
          viaDemande: g.action === 'sale',
          dossier,
          valeur: voitLaMarge ? formatEuro(Number(g.valueCents) || 0) : '',
          estimee: !!g.estimated,
          envoyeeLe: formatDateTimeFR(g.uploadedAt),
          corrigeeLe: g.restatedAt ? formatDateTimeFR(g.restatedAt) : '',
          remiseAZero: !!g.final,
        };
      }
    } catch (_) { /* non bloquant */ }

    return res.render('admin/order', {
      title: `Admin - ${orderDoc.number}`,
      savTickets,
      googleAdsVente,
      savTicketOuvert: savTickets.find((t) => t.ouvert) || null,
      dbConnected,
      errorMessage,
      successMessage,
      statusOptions: orderDoc.status === 'draft' ? getOrderStatusOptionsWithDraft() : getOrderStatusOptions(),
      cloningStatusOptions: getCloningStatusOptions(),
      returnStatusOptions: getReturnStatusOptions(),
      sourcingOptions: sourcingStatus.options(),
      timelineSteps,
      timelineRawDates: JSON.stringify({
        createdAt: orderDoc.createdAt || null,
        molliePaidAt: orderDoc.molliePaidAt || null,
        labelSentAt: orderDoc.cloningDates && orderDoc.cloningDates.labelSentAt || null,
        clientPieceReceivedAt: orderDoc.cloningDates && orderDoc.cloningDates.clientPieceReceivedAt || null,
        cloningStartedAt: orderDoc.cloningDates && orderDoc.cloningDates.cloningStartedAt || null,
        cloningCompletedAt: orderDoc.cloningDates && orderDoc.cloningDates.cloningCompletedAt || null,
        shippedToClientAt: orderDoc.cloningDates && orderDoc.cloningDates.shippedToClientAt || null,
      }),
      order: {
        id: String(orderDoc._id),
        number: orderDoc.number,
        dateTime: formatDateTimeFR(orderDoc.createdAt),
        archived: !!orderDoc.archived,
        archivedAt: orderDoc.archivedAt ? formatDateTimeFR(orderDoc.archivedAt) : '',
        archivedBy: orderDoc.archivedBy || '',
        deletedAt: orderDoc.deletedAt ? formatDateTimeFR(orderDoc.deletedAt) : '',
        deletedAtRaw: orderDoc.deletedAt || null,
        deletedBy: orderDoc.deletedBy || '',
        deleteReason: orderDoc.deleteReason || '',
        /* Le numéro de suivi a-t-il déjà été envoyé au client ? (encadré « Étiquette créée »
           qui affirmait toujours « Le client n'a pas été notifié »). */
        suiviDejaEnvoye: !!(orderDoc.notifications && Array.isArray(orderDoc.notifications.shipmentTrackingNumbersSent)
          && orderDoc.notifications.shipmentTrackingNumbersSent.length),
        statusKey: orderDoc.status,
        statusBadge: getOrderStatusBadge(orderDoc.status),
        orderType: orderDoc.orderType || 'standard',
        orderTypeLabel: getOrderTypeLabel(orderDoc.orderType),
        cloningStatus: orderDoc.cloningStatus || null,
        cloningStatusBadge: getCloningStatusBadge(orderDoc.cloningStatus),
        returnStatus: orderDoc.returnStatus || 'not_applicable',
        returnStatusBadge: getReturnStatusBadgeForOrder(orderDoc.returnStatus),
        cloningDates: orderDoc.cloningDates || {},
        cloningTracking: orderDoc.cloningTracking || {},
        cloningFailureNote: orderDoc.cloningFailureNote || '',
        returnDates: orderDoc.returnDates || {},
        sourcing: (() => {
          const s = orderDoc.sourcing || {};
          const st = sourcingStatus.normalizeStatus(s.status);
          const lbl = sourcingStatus.LABELS[st];
          const due = sourcingStatus.dueDate(s);
          return {
            status: st, label: lbl.label, badge: lbl.badge, dot: lbl.dot,
            orderedAt: s.orderedAt ? formatDateTimeFR(s.orderedAt) : '',
            orderedAtInput: s.orderedAt ? new Date(s.orderedAt).toISOString().slice(0, 10) : '',
            expectedDays: Number.isFinite(s.expectedDays) ? s.expectedDays : '',
            dueDate: due ? formatDateTimeFR(due) : '',
            overdue: sourcingStatus.isOverdue(s),
            note: s.note || '',
            relevant: sourcingStatus.PRESHIP_STATUSES.indexOf(orderDoc.status) !== -1,
          };
        })(),
        tva: (() => {
          const p = orderDoc.purchase || {};
          const scheme = String(orderDoc.vatScheme || 'normal');
          const a = vatScheme.apercu(orderDoc, {});
          const exportUk = !!(orderDoc.vat && orderDoc.vat.export);
          const autoliquidee = exportUk || !!(orderDoc.vat && orderDoc.vat.reverseCharge);
          return {
            scheme,
            /* Le libellé dit le régime ET son fondement : sur une facture, un
               régime sans texte n'aide personne à le vérifier plus tard. */
            label: exportUk
              ? 'Export hors UE — exonérée (art. 262 I)'
              : autoliquidee
              ? 'Autoliquidation UE (art. 283-1)'
              : (scheme === 'margin' ? 'TVA sur marge (art. 297 A)' : 'TVA 20 % (taux normal)'),
            autoliquidee,
            decidedAt: p.decidedAt ? formatDateTimeFR(p.decidedAt) : '',
            decidedByName: p.decidedByName || '',
            supplier: p.supplier || '',
            invoiceRef: p.invoiceRef || '',
            supplierRegime: p.supplierRegime || '',
            purchaseInput: Number.isFinite(p.priceCents) ? (p.priceCents / 100).toFixed(2) : '',
            factureAchat: (p.invoiceFile && p.invoiceFile.uploadedAt)
              ? {
                  nom: p.invoiceFile.originalName || 'facture-achat.pdf',
                  taille: Math.max(1, Math.round((p.invoiceFile.sizeBytes || 0) / 1024)),
                  deposeeLe: formatDateTimeFR(p.invoiceFile.uploadedAt),
                  deposeePar: p.invoiceFile.uploadedByName || '',
                }
              : null,
            baseCents: a.baseCents,
            tvaNormaleCents: a.tvaNormaleCents,
            tvaMargeCents: a.tvaMargeCents,
            economieCents: a.economieCents,
            margeCommercialeCents: a.margeCommercialeCents,
            regimesFournisseur: vatScheme.REGIMES_FOURNISSEUR,
          };
        })(),
        statusHistory,
        customer,
        customerEmail: user && user.email ? user.email : '',
        customerSmsOptIn: user && user.smsOptIn ? true : false,
        customerSmsOptInAt: user && user.smsOptInAt ? formatDateTimeFR(user.smsOptInAt) : '',
        accountType: orderDoc.accountType,
        vehicle: orderDoc.vehicle
          ? {
              identifierType: orderDoc.vehicle.identifierType || '',
              plate: orderDoc.vehicle.plate || '',
              vin: orderDoc.vehicle.vin || '',
              consentAt: orderDoc.vehicle.consentAt ? formatDateTimeFR(orderDoc.vehicle.consentAt) : '',
              providedAt: orderDoc.vehicle.providedAt ? formatDateTimeFR(orderDoc.vehicle.providedAt) : '',
            }
          : null,
        legal: orderDoc.legal
          ? {
              cgvAcceptedAt: orderDoc.legal.cgvAcceptedAt ? formatDateTimeFR(orderDoc.legal.cgvAcceptedAt) : '',
              cgvSlug: orderDoc.legal.cgvSlug || 'cgv',
              cgvUpdatedAt: orderDoc.legal.cgvUpdatedAt ? formatDateTimeFR(orderDoc.legal.cgvUpdatedAt) : '',
            }
          : null,
        isManual: !!orderDoc.isManual,
        createdBy: createdByAdmin ? `${createdByAdmin.firstName || ''} ${createdByAdmin.lastName || ''}`.trim() : null,
        createdAt: formatDateTimeFR(orderDoc.createdAt),
        sourceChannel: orderDoc.source && orderDoc.source.channel ? orderDoc.source.channel : 'website',
        sourceDetail: orderDoc.source && orderDoc.source.detail ? orderDoc.source.detail : '',
        attribution: formatAttribution(orderDoc.attribution, formatDateTimeFR),
        visitorSessionId,
        noteInternal: orderDoc.noteInternal || '',
        noteClient: orderDoc.noteClient || '',
        quoteReference: orderDoc.quoteReference || '',
        consigne,
        shippingMethod: orderDoc.shippingMethod || 'domicile',
        shippingCostCents,
        shippingCost: formatEuro(shippingCostCents),
        shippingAddress: orderDoc.shippingAddress || null,
        billingAddress: orderDoc.billingAddress || null,
        items,
        shipments,
        documents: orderDocuments,
        allDocuments,
        refunds: viewRefunds,
        refundsTotal: formatEuro(refundsTotalCents),
        refundsTotalCents,
        refundableLeft: formatEuro(refundableLeftCents),
        refundableLeftCents,
        creditNotesSeuls: viewCreditNotesSeuls,
        creditNotesTotal: formatEuro(creditNotesTotalCents),
        avoirableLeft: formatEuro(avoirableLeftCents),
        avoirableLeftCents,
        refundDefaultMethod,
        molliePaymentId: orderDoc.molliePaymentId || '',
        molliePaymentStatus: orderDoc.molliePaymentStatus || '',
        scalapayOrderToken: orderDoc.scalapayOrderToken || '',
        scalapayStatus: orderDoc.scalapayStatus || '',
        itemsSubtotal: formatEuro(itemsSubtotalCents),
        clientDiscountPercent,
        clientDiscountCents,
        promoCode,
        promoDiscountCents,
        itemsTotalAfterDiscount: formatEuro(itemsTotalAfterDiscountCents),
        itemsTotalAfterDiscountCents,
        ht: formatEuro(htCents),
        vat: formatEuro(vatCents),
        total: formatEuro(totalCents),
        totalCents,
        emailsSent: Array.isArray(orderDoc.emailsSent)
          ? orderDoc.emailsSent.map((e) => {
              const typeLabels = {
                order_confirmation: 'Confirmation de commande',
                shipment_tracking: 'Suivi d\'expédition',
                delivery_confirmed: 'Livraison confirmée',
                consigne_start: 'Consigne : retour pièce',
                consigne_received: 'Consigne reçue',
                consigne_reminder_soon: 'Rappel consigne',
                consigne_overdue: 'Consigne en retard',
                status_change_validee: 'Statut : Validée',
                status_change: 'Changement de statut',
                delivery_estimate: 'Date de livraison annoncée',
              };
              return {
                type: e.type || '',
                typeLabel: typeLabels[e.type] || e.type || '—',
                sentAt: formatDateTimeFR(e.sentAt),
                recipientEmail: e.recipientEmail || '',
                status: e.status || 'sent',
                reason: e.reason || '',
              };
            })
          : [],
        smsSent: Array.isArray(orderDoc.smsSent)
          ? orderDoc.smsSent.map((s) => {
              const smsTypeLabels = {
                order_confirmation: 'Confirmation commande',
                shipment_tracking: 'Suivi expédition',
                delivery_confirmed: 'Livraison confirmée',
                consigne_reminder_soon: 'Rappel consigne',
                consigne_overdue: 'Consigne en retard',
                consigne_received: 'Consigne reçue',
                status_change: 'Changement statut',
                cloning_label_sent: 'Étiquette clonage',
                cloning_piece_received: 'Pièce reçue (clonage)',
                cloning_cloning_done: 'Clonage terminé',
                cloning_cloning_failed: 'Clonage échoué',
              };
              return {
                type: s.type || '',
                typeLabel: smsTypeLabels[s.type] || s.type || '—',
                sentAt: formatDateTimeFR(s.sentAt),
                recipientPhone: s.recipientPhone || '',
                status: s.status || 'sent',
                reason: s.reason || '',
              };
            })
          : [],
      },
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * Change le statut d'une commande, avec TOUT ce qui s'y rattache : historique,
 * lignes de consigne à la livraison, décrément de stock à la sortie du
 * brouillon, e-mails et SMS au client, rapprochement des leads.
 *
 * Partagé par le formulaire de la fiche (postAdminUpdateOrderStatus) et les
 * actions en un clic de la liste (postAdminAvancerCommande) : un changement de
 * statut produit les mêmes effets, d'où qu'il vienne — sauf le message
 * « commande validée », voir `notifierClient`.
 *
 * `notifierClient: false` n'envoie pas l'e-mail ni le SMS « commande validée »
 * du passage en payée / en préparation. La liste s'en sert : pour elle, « En
 * préparation » n'est qu'une étape interne (appro tranchée), franchie sur
 * CHAQUE commande — le client a déjà sa confirmation de commande au paiement
 * (159 envoyées en 90 jours) ; ce second message n'était parti que 3 fois en
 * 90 jours avant la liste, et serait devenu systématique.
 *
 * @returns {Promise<{ changed: boolean, existing: object|null }>}
 */
async function appliquerStatutCommande(orderId, status, { changedBy = 'admin', notifierClient = true } = {}) {
  const existing = await Order.findById(orderId)
    .select('_id number userId status items consigne notifications')
    .lean();
  if (!existing) return { changed: false, existing: null };
  if (existing.status === status) return { changed: false, existing };

  const setPatch = { status };
  if (status === 'delivered') {
    const lines = existing && existing.consigne && Array.isArray(existing.consigne.lines)
      ? existing.consigne.lines
      : [];

    if (lines.length) {
      const now = new Date();
      const updatedLines = lines.map((l) => {
        if (!l) return l;
        if (l.receivedAt) return l;
        if (l.startAt && l.dueAt) return l;
        const delayDays = Number.isFinite(l.delayDays) ? Math.max(0, Math.floor(l.delayDays)) : 30;
        const dueAt = new Date(now);
        dueAt.setDate(dueAt.getDate() + delayDays);
        /* Spread pour PRÉSERVER les champs d'encaissement (charged,
         * chargedCents, refundedAt, refundedCents) — sinon le passage en
         * « delivered » effacerait l'info de consigne encaissée. */
        return {
          ...l,
          delayDays,
          startAt: now,
          dueAt,
        };
      });
      /* Chemin pointé : ne PAS écraser le reste de l'objet consigne
       * (chargedTotalCents, refundedTotalCents…). */
      setPatch['consigne.lines'] = updatedLines;
    }
  }

  await Order.findByIdAndUpdate(orderId, {
    $set: setPatch,
    $push: {
      statusHistory: {
        status,
        changedAt: new Date(),
        changedBy,
      },
    },
  });

  /* When transitioning FROM draft to any active status, decrement stock */
  if (existing.status === 'draft' && status !== 'draft' && status !== 'cancelled') {
    const items = Array.isArray(existing.items) ? existing.items : [];
    for (const item of items) {
      if (item && item.productId) {
        await Product.updateOne(
          { _id: item.productId, stockQty: { $ne: null } },
          { $inc: { stockQty: -item.quantity } }
        );
      }
    }
  }

  if (status === 'delivered') {
    /* Consigne (retour ancienne pièce) + confirmation de livraison —
       factorisé dans un service, aussi appelé par le robot de suivi
       (jobs/syncShipmentTracking) quand la livraison est détectée
       automatiquement. Idempotent (anti-doublon notifications.*SentAt). */
    const { sendDeliveredNotifications } = require('../services/orderDeliveredNotifications');
    await sendDeliveredNotifications(orderId);
  } else if (status === 'paid' || status === 'processing') {
    // Send status change notification for paid/processing orders
    if (notifierClient) {
      try {
        const user = existing && existing.userId
          ? await User.findById(existing.userId).select('_id email firstName').lean()
          : null;

        if (user && user.email) {
          const sent = await emailService.sendOrderStatusChangeEmail({
            order: existing,
            user,
            newStatus: status,
            message: 'Votre commande a été validée et va être préparée dans les meilleurs délais.',
          });
          emailService.logEmailSent({ orderId: existing._id, emailType: 'status_change', recipientEmail: user.email, result: sent });
          smsService.sendOrderStatusChangeSms({ order: existing, user, newStatus: status }).catch(() => {});
          if (sent && sent.ok) {
            await Order.updateOne(
              { _id: existing._id },
              { $set: { 'notifications.statusChangeSentAt': new Date() } }
            );
          }
        }
      } catch (err) {
        console.error('Erreur email changement statut (admin) :', err && err.message ? err.message : err);
      }
    }

    /* Rapprochement leads : commande passée « payée » À LA MAIN (virement,
       téléphone…) → sortir les leads du client de « À traiter » et poser
       le badge « A commandé ». Le checkout en ligne le fait déjà ; sans
       cet appel, un client encaissé manuellement restait « à relancer ». */
    try {
      const { markLeadsRecoveredForOrder } = require('../services/leadRecovery');
      await markLeadsRecoveredForOrder(existing);
    } catch (_) { /* non-bloquant */ }
  }
  return { changed: true, existing };
}

async function postAdminUpdateOrderStatus(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId } = req.params;
    const status = typeof req.body.status === 'string' ? req.body.status : '';

    if (!dbConnected) return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.redirect('/admin/commandes');

    const allowed = new Set(getOrderStatusOptionsWithDraft().map((o) => o.key));
    if (!allowed.has(status)) {
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const changedBy = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email)
      : 'admin';
    const { existing } = await appliquerStatutCommande(orderId, status, { changedBy });
    if (!existing) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: 'Commande introuvable.' });
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    req.session.adminOrderSuccess = 'Statut mis à jour.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Statut mis à jour.', data: { id: orderId, status: status } });
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

/**
 * Met à jour l'approvisionnement de la pièce (order.sourcing). Partagé par le
 * formulaire (postAdminUpdateOrderSourcing) et les actions en un clic de la
 * liste (postAdminAvancerCommande). Au passage en « commandée », horodate la
 * commande fournisseur et pose un délai attendu (saisi, sinon le précédent,
 * sinon le défaut) : c'est ce qui alimente l'alerte de retard fournisseur.
 *
 * @returns {Promise<boolean>} false si la commande n'existe pas
 */
async function appliquerApproCommande(orderId, status, { adminName = 'Admin', orderedAt, expectedDays, note } = {}) {
  const order = await Order.findById(orderId).select('sourcing').lean();
  if (!order) return false;
  const prev = order.sourcing || {};

  const set = { 'sourcing.status': status, 'sourcing.updatedAt': new Date(), 'sourcing.updatedBy': adminName };

  if (status === 'commandee') {
    let dateCommande = prev.orderedAt ? new Date(prev.orderedAt) : null;
    if (orderedAt) { const d = new Date(orderedAt); if (!Number.isNaN(d.getTime())) dateCommande = d; }
    if (!dateCommande) dateCommande = new Date();
    set['sourcing.orderedAt'] = dateCommande;
    let days = Number.parseInt(expectedDays, 10);
    if (!Number.isFinite(days) || days <= 0) {
      days = (Number.isFinite(prev.expectedDays) && prev.expectedDays > 0) ? prev.expectedDays : sourcingStatus.DEFAULT_EXPECTED_DAYS;
    }
    set['sourcing.expectedDays'] = Math.min(3650, days);
  }
  if (typeof note === 'string') set['sourcing.note'] = note.trim().slice(0, 1000);

  await Order.updateOne({ _id: orderId }, { $set: set });
  return true;
}

/* Approvisionnement de la pièce : édition inline (liste) + formulaire (détail).
 * Met à jour order.sourcing.{status, orderedAt, expectedDays, note}. Quand on
 * passe à « commandée », on horodate la commande fournisseur (date du body sinon
 * maintenant) + un délai attendu (body sinon défaut) → alimente l'alerte retard. */
async function postAdminUpdateOrderSourcing(req, res) {
  try {
    if (mongoose.connection.readyState !== 1) {
      if (wantsJsonResponse(req)) return res.status(503).json({ ok: false, error: 'Base indisponible.' });
      return res.redirect('/admin/commandes');
    }
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
      return res.redirect('/admin/commandes');
    }
    const b = req.body || {};
    const status = sourcingStatus.STATUSES.indexOf(String(b.status || '').trim()) !== -1 ? String(b.status).trim() : null;
    if (!status) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: 'Statut d\'approvisionnement invalide.' });
      req.session.adminOrderError = 'Statut d\'approvisionnement invalide.';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const adminName = (req.session && req.session.admin && (req.session.admin.displayName || req.session.admin.email)) || 'Admin';
    const trouvee = await appliquerApproCommande(orderId, status, {
      adminName, orderedAt: b.orderedAt, expectedDays: b.expectedDays, note: b.note,
    });
    if (!trouvee) {
      if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
      return res.redirect('/admin/commandes');
    }

    const fresh = await Order.findById(orderId).select('sourcing').lean();
    const s = fresh.sourcing || {};
    const st = sourcingStatus.normalizeStatus(s.status);
    const lbl = sourcingStatus.LABELS[st];
    const due = sourcingStatus.dueDate(s);
    const payload = {
      ok: true,
      sourcing: {
        status: st, label: lbl.label, badge: lbl.badge, dot: lbl.dot,
        orderedAt: s.orderedAt ? formatDateTimeFR(s.orderedAt) : '',
        expectedDays: Number.isFinite(s.expectedDays) ? s.expectedDays : null,
        dueDate: due ? formatDateTimeFR(due) : '',
        overdue: sourcingStatus.isOverdue(s),
        note: s.note || '',
      },
    };
    if (wantsJsonResponse(req)) return res.json(payload);
    req.session.adminOrderSuccess = 'Approvisionnement mis à jour.';
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    console.error('[admin] postAdminUpdateOrderSourcing failed:', err && err.message);
    if (wantsJsonResponse(req)) return res.status(500).json({ ok: false, error: 'Erreur serveur.' });
    req.session.adminOrderError = 'Erreur lors de la mise à jour de l\'approvisionnement.';
    return res.redirect(`/admin/commandes/${encodeURIComponent(req.params.orderId || '')}`);
  }
}

/** Convertit un montant saisi (« 1 234,56 », « 1234.56 ») en centimes. null si vide/invalide. */
function montantSaisiEnCentimes(valeur) {
  if (valeur == null) return null;
  const txt = String(valeur).replace(/\s/g, '').replace(',', '.').trim();
  if (!txt) return null;
  const n = Number.parseFloat(txt);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

/**
 * Régime de TVA d'une vente — décision manuelle, après réception de la facture
 * fournisseur.
 *
 * Le refus est volontairement bloquant quand la marge n'est pas justifiable :
 * une facture émise sous marge à tort est un redressement, alors que rester à
 * 20 % n'est jamais irrégulier (art. 297 C). Entre les deux erreurs possibles,
 * on choisit toujours celle qui ne coûte que de l'argent.
 */
async function postAdminUpdateOrderVatScheme(req, res) {
  const orderId = req.params.orderId;
  const echec = (message, code) => {
    if (wantsJsonResponse(req)) return res.status(code || 400).json({ ok: false, error: message });
    req.session.adminOrderError = message;
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId || '')}`);
  };

  try {
    if (mongoose.connection.readyState !== 1) return echec('Base indisponible.', 503);
    if (!mongoose.Types.ObjectId.isValid(orderId)) return echec('Commande introuvable.', 404);
    /* L'upload est optionnel, mais un fichier refusé (trop gros, pas un PDF)
       doit le dire — sinon on enregistrerait le régime en laissant croire que
       le justificatif est joint. */
    if (req.uploadError) return echec(req.uploadError);

    const order = await Order.findById(orderId)
      .select('totalCents consigne vat vatScheme purchase invoice number')
      .lean();
    if (!order) return echec('Commande introuvable.', 404);

    const b = req.body || {};
    const scheme = String(b.vatScheme || '').trim() === 'margin' ? 'margin' : 'normal';
    const purchaseCents = montantSaisiEnCentimes(b.purchasePrice);
    const supplierRegime = vatScheme.REGIME_FOURNISSEUR_KEYS.indexOf(String(b.supplierRegime || '')) !== -1
      ? String(b.supplierRegime)
      : '';

    if (scheme === 'margin') {
      const verdict = vatScheme.verifierMarge(order, { purchaseCents, supplierRegime });
      if (!verdict.ok) return echec(verdict.raison);
    }

    const adminName = (req.session && req.session.admin
      && (req.session.admin.displayName || req.session.admin.email)) || 'Admin';

    const set = {
      vatScheme: scheme,
      'purchase.decidedAt': new Date(),
      'purchase.decidedByName': adminName,
    };
    /* Seuls les champs RÉELLEMENT envoyés sont écrits. Le formulaire les poste
       tous, donc vider une case la vide bien ; mais un appel partiel n'efface
       plus au passage le fournisseur ou la référence de facture — c'est la
       trace qui justifie la marge en cas de contrôle. */
    if (b.supplier !== undefined) set['purchase.supplier'] = String(b.supplier || '').trim().slice(0, 200);
    if (b.invoiceRef !== undefined) set['purchase.invoiceRef'] = String(b.invoiceRef || '').trim().slice(0, 200);
    if (b.supplierRegime !== undefined) set['purchase.supplierRegime'] = supplierRegime;
    /* Le prix d'achat se conserve même en régime normal : c'est lui qui donne
       la marge réelle, et il évite de rouvrir la facture fournisseur si la
       vente bascule plus tard. */
    if (purchaseCents != null) set['purchase.priceCents'] = purchaseCents;

    /* Facture fournisseur jointe : elle remplace la précédente. Un seul
       justificatif par vente — une commande = une pièce = une facture d'achat
       (223 lignes sur 224 sont en quantité 1). */
    let fichierJoint = false;
    if (req.file && req.file.buffer && req.file.buffer.length) {
      set['purchase.invoiceFile'] = {
        originalName: String(req.file.originalname || 'facture-achat.pdf').slice(0, 200),
        mimeType: req.file.mimetype || 'application/pdf',
        sizeBytes: req.file.size || req.file.buffer.length,
        data: req.file.buffer,
        uploadedAt: new Date(),
        uploadedByName: adminName,
      };
      fichierJoint = true;
    }

    await Order.updateOne({ _id: orderId }, { $set: set });

    const apercu = vatScheme.apercu(
      { ...order, vatScheme: scheme },
      { purchaseCents: purchaseCents != null ? purchaseCents : undefined }
    );

    if (wantsJsonResponse(req)) {
      return res.json({ ok: true, vatScheme: scheme, apercu, factureAchatJointe: fichierJoint });
    }

    /* On annonce l'effet en euros, pas juste « enregistré » : c'est le seul
       retour qui permet de repérer une saisie à côté de la plaque (un prix
       d'achat en HT au lieu de TTC, un zéro en trop). */
    let msg = scheme === 'margin'
      ? `TVA sur marge appliquée — TVA due ${(apercu.tvaMargeCents / 100).toFixed(2)} € `
        + `au lieu de ${(apercu.tvaNormaleCents / 100).toFixed(2)} € `
        + `(économie ${(apercu.economieCents / 100).toFixed(2)} €).`
      : 'Vente au taux normal (20 %).';
    /* Une facture déjà émise porte l'ancien régime : le PDF se régénère à la
       volée, mais le client, lui, a peut-être déjà reçu l'ancienne version. */
    if (order.invoice && order.invoice.number) {
      msg += ' ⚠ La facture ' + order.invoice.number + ' était déjà émise : renvoie-la au client si elle est partie.';
    }
    if (fichierJoint) msg += ' Facture d\'achat jointe.';
    /* Réclamer la marge sans le justificatif, c'est tenir une position qu'on ne
       peut pas défendre : en contrôle, l'administration qui ne peut pas
       vérifier (PV − PA) reconstitue la TVA sur le prix de vente entier. On ne
       bloque pas — le PDF n'est pas toujours sous la main — mais on le dit. */
    const aDejaUnJustificatif = fichierJoint
      || !!(order.purchase && order.purchase.invoiceFile && order.purchase.invoiceFile.uploadedAt);
    if (scheme === 'margin' && !aDejaUnJustificatif) {
      msg += ' ⚠ Aucune facture d\'achat jointe : sans elle, la marge est indéfendable en cas de contrôle.';
    }
    req.session.adminOrderSuccess = msg;
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    console.error('[admin] postAdminUpdateOrderVatScheme failed:', err && err.message);
    return echec('Erreur lors de la mise à jour du régime de TVA.', 500);
  }
}

async function getAdminOrderPurchaseInvoice(req, res) {
  try {
    const found = await purchaseInvoice.charger(req.params.orderId);
    if (!found) return res.status(404).send('Aucune facture d\'achat sur cette commande.');
    res.setHeader('Content-Type', found.meta.mimeType || 'application/pdf');
    res.setHeader('Content-Disposition',
      `inline; filename="${purchaseInvoice.nomFichier(found.orderNumber, found.meta)}"`);
    return res.send(found.bytes);
  } catch (err) {
    console.error('[admin] getAdminOrderPurchaseInvoice failed:', err && err.message);
    return res.status(500).send('Erreur serveur.');
  }
}

async function postAdminDeleteOrderPurchaseInvoice(req, res) {
  const orderId = req.params.orderId;
  try {
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }
    await Order.updateOne({ _id: orderId }, { $unset: { 'purchase.invoiceFile': '' } });
    req.session.adminOrderSuccess = 'Facture d\'achat supprimée.';
  } catch (err) {
    console.error('[admin] postAdminDeleteOrderPurchaseInvoice failed:', err && err.message);
    req.session.adminOrderError = 'Suppression impossible.';
  }
  return res.redirect(`/admin/commandes/${encodeURIComponent(orderId || '')}`);
}

async function postAdminUpdateOrderType(req, res) {
  try {
    const { orderId } = req.params;
    const orderType = typeof req.body.orderType === 'string' ? req.body.orderType : '';

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ ok: false, error: 'ID commande invalide.' });
    }

    const allowed = ['standard', 'exchange', 'exchange_cloning'];
    if (!allowed.includes(orderType)) {
      return res.status(400).json({ ok: false, error: 'Type de commande invalide.' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    }

    order.orderType = orderType;
    await order.save();

    if (wantsJsonResponse(req)) {
      return res.json({ ok: true, orderType, orderTypeLabel: getOrderTypeLabel(orderType) });
    }
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    if (wantsJsonResponse(req)) {
      return res.status(500).json({ ok: false, error: 'Erreur serveur.' });
    }
    return res.redirect(`/admin/commandes/${encodeURIComponent(req.params.orderId)}`);
  }
}

async function postAdminCreateReturnFromOrder(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId } = req.params;

    if (!dbConnected) {
      req.session.adminOrderError = "La base de données n'est pas disponible.";
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.redirect('/admin/commandes');
    }

    const orderDoc = await Order.findById(orderId)
      .select('_id number userId accountType')
      .lean();
    if (!orderDoc) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    const changedBy = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email)
      : 'admin';

    const createdAt = new Date();
    let rr;
    for (let i = 0; i < 3; i += 1) {
      const number = `R${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      try {
        rr = await ReturnRequest.create({
          number,
          orderId: orderDoc._id,
          orderNumber: orderDoc.number,
          userId: orderDoc.userId,
          accountType: orderDoc.accountType,
          reason: '',
          message: '',
          status: 'en_attente',
          statusHistory: [{ status: 'en_attente', changedAt: createdAt, changedBy }],
          adminNote: '',
        });
        break;
      } catch (e) {
        if (!(e && e.code === 11000)) throw e;
      }
    }

    if (!rr) {
      req.session.adminOrderError = "Impossible de créer le retour pour le moment.";
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Retour créé.', data: { returnId: String(rr._id) } });
    return res.redirect(`/admin/retours/${encodeURIComponent(String(rr._id))}`);
  } catch (err) {
    return next(err);
  }
}

async function postAdminAddOrderShipment(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId } = req.params;

    if (!dbConnected) return res.redirect('/admin/commandes');
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.redirect('/admin/commandes');

    const existing = await Order.findById(orderId)
      .select('_id number userId notifications')
      .lean();
    if (!existing) {
      if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    if (req.uploadError) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: req.uploadError });
      req.session.adminOrderError = req.uploadError;
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const label = getTrimmedString(req.body.label);
    const carrier = getTrimmedString(req.body.carrier);
    const trackingNumber = getTrimmedString(req.body.trackingNumber);
    const note = getTrimmedString(req.body.note);
    const stampDocument = req.body.stampDocument === 'on' || req.body.stampDocument === 'true' || req.body.stampDocument === '1';

    if (!trackingNumber) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: 'Merci de renseigner un numéro de suivi.' });
      req.session.adminOrderError = 'Merci de renseigner un numéro de suivi.';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const adminEmail = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email)
      : 'admin';

    // Handle document upload + optional PDF stamping
    let documentData = null;
    let documentProcessingError = null;
    const userAttachedFile = !!(req.file && req.file.buffer && req.file.buffer.length > 0);
    if (userAttachedFile) {
      try {
        const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');

        let pdfBytes = req.file.buffer;
        let stamped = false;

        if (stampDocument) {
          try {
            const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
            const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
            const pages = pdfDoc.getPages();
            const stampText = `Commande ${existing.number}`;
            const fontSize = 10;

            for (const page of pages) {
              const { width } = page.getSize();
              const textWidth = helveticaBold.widthOfTextAtSize(stampText, fontSize);
              page.drawText(stampText, {
                x: width - textWidth - 15,
                y: 15,
                size: fontSize,
                font: helveticaBold,
                color: rgb(0.3, 0.3, 0.3),
              });
            }

            pdfBytes = await pdfDoc.save();
            stamped = true;
          } catch (stampErr) {
            console.warn('PDF stamp failed, saving original:', stampErr && stampErr.message ? stampErr.message : stampErr);
          }
        }

        // Store file data in MongoDB instead of disk (Render has ephemeral filesystem)
        const fileBuffer = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);

        documentData = {
          originalName: req.file.originalname || 'document.pdf',
          storedName: '',
          storedPath: '',
          mimeType: 'application/pdf',
          sizeBytes: fileBuffer.length,
          stamped,
          fileData: fileBuffer,
          uploadedAt: new Date(),
        };

        console.log(`[shipment-doc] Document prepared for order ${existing.number}: ${documentData.originalName} (${fileBuffer.length} bytes, stamped=${stamped})`);
      } catch (docErr) {
        documentProcessingError = docErr && docErr.message ? docErr.message : String(docErr);
        console.error(`[shipment-doc] Erreur traitement document expédition pour ${existing.number}:`, documentProcessingError);
      }
    }

    const shipmentId = new mongoose.Types.ObjectId();
    const shipmentEntry = {
      _id: shipmentId,
      label,
      carrier,
      trackingNumber,
      note,
      createdAt: new Date(),
      createdBy: adminEmail,
    };
    if (documentData) {
      shipmentEntry.document = documentData;
    }

    try {
      await Order.findByIdAndUpdate(orderId, {
        $push: { shipments: shipmentEntry },
      });
    } catch (pushErr) {
      const msg = pushErr && pushErr.message ? pushErr.message : 'erreur base de données';
      console.error(`[shipment-doc] $push échoué pour ${existing.number}:`, msg);
      req.session.adminOrderError = `Impossible d'enregistrer le suivi : ${msg}.`;
      if (wantsJsonResponse(req)) return res.status(500).json({ ok: false, error: req.session.adminOrderError });
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    // Defensive verification: if the user attached a file, confirm fileData was persisted (bypass select:false via native query)
    if (userAttachedFile && documentData) {
      try {
        const verify = await Order.collection.findOne(
          { _id: new mongoose.Types.ObjectId(orderId), 'shipments._id': shipmentId },
          { projection: { 'shipments.$': 1 } }
        );
        const persistedDoc = verify && Array.isArray(verify.shipments) && verify.shipments[0] && verify.shipments[0].document;
        const rawFileData = persistedDoc && persistedDoc.fileData;
        const persistedSize = rawFileData
          ? (rawFileData.buffer && typeof rawFileData.buffer.length === 'number' ? rawFileData.buffer.length : (typeof rawFileData.length === 'number' ? rawFileData.length : 0))
          : 0;
        if (!persistedDoc || !persistedSize) {
          console.error(`[shipment-doc] Vérification post-save KO : document NON persisté pour ${existing.number} (shipmentId=${shipmentId}). Le PDF ne sera pas visible.`);
          req.session.adminOrderError = "Le suivi a été ajouté mais le PDF n'a pas pu être enregistré (le fichier est peut-être trop volumineux). Réessayez avec un PDF plus léger.";
        } else {
          console.log(`[shipment-doc] Vérification OK : ${persistedSize} bytes persistés pour ${existing.number} (shipmentId=${shipmentId}).`);
        }
      } catch (verifyErr) {
        console.warn(`[shipment-doc] Vérification post-save impossible :`, verifyErr && verifyErr.message ? verifyErr.message : verifyErr);
      }
    } else if (userAttachedFile && !documentData) {
      console.warn(`[shipment-doc] L'utilisateur a joint un fichier mais le traitement a échoué pour ${existing.number} (raison : ${documentProcessingError || 'inconnue'}).`);
      req.session.adminOrderError = `Le suivi a été ajouté mais le PDF n'a pas pu être traité : ${documentProcessingError || 'erreur inconnue'}.`;
    }

    // Skip shipment tracking email for "Récupération clonage" — a dedicated cloning label email is sent instead
    const _isRecupClonageLabel = label.toLowerCase().includes('cupération clonage') || label.toLowerCase().includes('recuperation clonage') || label.toLowerCase() === 'récupération clonage';
    /* « Retour » = colis qui REVIENT du client : l'e-mail « votre commande est expédiée »
       (+ facture) et le SMS de suivi n'ont pas de sens. */
    const _isRetourLabel = label === 'Retour';
    let clientNotifieSuivi = false;
    if (!_isRecupClonageLabel && !_isRetourLabel) {
      try {
        const alreadySent = existing
          && existing.notifications
          && Array.isArray(existing.notifications.shipmentTrackingNumbersSent)
          && existing.notifications.shipmentTrackingNumbersSent.includes(trackingNumber);

        if (!alreadySent && existing.userId) {
          const user = await User.findById(existing.userId).select('_id email firstName smsOptIn').lean();
          if (user && user.email) {
            const sent = await emailService.sendShipmentTrackingEmail({
              order: { _id: existing._id, number: existing.number },
              user,
              shipment: { label, carrier, trackingNumber },
            });
            emailService.logEmailSent({ orderId: existing._id, emailType: 'shipment_tracking', recipientEmail: user.email, result: sent });
            smsService.sendShipmentTrackingSms({ order: existing, user, shipment: { label, carrier, trackingNumber } }).catch(() => {});
            clientNotifieSuivi = !!(sent && sent.ok);

            if (sent && sent.ok) {
              await Order.updateOne(
                {
                  _id: existing._id,
                  $or: [
                    { 'notifications.shipmentTrackingNumbersSent': { $exists: false } },
                    { 'notifications.shipmentTrackingNumbersSent': { $ne: trackingNumber } },
                  ],
                },
                {
                  $set: { 'notifications.shipmentLastSentAt': new Date() },
                  $addToSet: { 'notifications.shipmentTrackingNumbersSent': trackingNumber },
                }
              );
            }
          }
        }
      } catch (err) {
        console.error('Erreur email expédition (admin) :', err && err.message ? err.message : err);
      }
    }

    const track17ApiKey = typeof process.env.TRACK17_API_KEY === 'string'
      ? process.env.TRACK17_API_KEY.trim()
      : '';

    const isProd = process.env.NODE_ENV === 'production';
    const track17EnabledRaw = typeof process.env.TRACK17_ENABLED === 'string'
      ? process.env.TRACK17_ENABLED.trim().toLowerCase()
      : '';

    let track17Enabled = isProd;
    if (track17EnabledRaw) {
      track17Enabled = ['1', 'true', 'yes', 'on'].includes(track17EnabledRaw);
    }

    if (track17Enabled && track17ApiKey) {
      try {
        await track17.registerTracking(track17ApiKey, trackingNumber);
      } catch (err) {
        console.warn('17Track: init tracking failed:', err && err.message ? err.message : err);
      }
    }

    // ─── Auto-advance clonage if label is "Récupération clonage" ───
    let cloningEmailSent = false;
    const isRecupClonage = label.toLowerCase().includes('cupération clonage') || label.toLowerCase().includes('recuperation clonage') || label.toLowerCase() === 'récupération clonage';
    if (isRecupClonage) {
      try {
        const orderForClonage = await Order.findById(orderId);
        if (orderForClonage && orderForClonage.orderType === 'exchange_cloning' && orderForClonage.cloningStatus === 'pending_label') {
          orderForClonage.cloningStatus = 'label_sent';
          if (carrier || trackingNumber) {
            orderForClonage.cloningTracking = {
              carrier: carrier || '',
              trackingNumber: trackingNumber || '',
              trackingUrl: generateTrackingUrl(carrier, trackingNumber),
            };
          }
          orderForClonage._statusChangedBy = adminEmail;
          orderForClonage._statusChangeNote = 'Étiquette de récupération ajoutée via suivi';
          await orderForClonage.save();

          // Send cloning label email to client
          try {
            const clientUser = orderForClonage.userId ? await User.findById(orderForClonage.userId).lean() : null;
            if (clientUser && clientUser.email) {
              const labelPdfBuffer = documentData && documentData.fileData
                ? documentData.fileData
                : null;
              const { sendCloningLabelEmail } = require('../services/emailService');
              await sendCloningLabelEmail({
                order: orderForClonage.toObject ? orderForClonage.toObject() : orderForClonage,
                user: clientUser,
                labelPdfBuffer,
              });
              smsService.sendCloningStepSms({ order: orderForClonage.toObject ? orderForClonage.toObject() : orderForClonage, user: clientUser, step: 'label_sent' }).catch(() => {});
              cloningEmailSent = true;
            }
          } catch (emailErr) {
            console.error('[clonage-label] Erreur envoi email:', emailErr && emailErr.message ? emailErr.message : emailErr);
          }
        }
      } catch (clonageErr) {
        console.error('[clonage-label] Erreur auto-advance:', clonageErr && clonageErr.message ? clonageErr.message : clonageErr);
      }
    }

    // ─── Auto-advance to 'shipped' when adding a shipment ───
    // - Pour les commandes clonage : uniquement si label "Envoi"/"Envoi partiel" + cloningStatus='cloning_done'
    // - Pour les commandes standard : tout ajout de suivi (sauf "Récupération clonage") déclenche le passage à 'shipped'
    let autoShipped = false;
    let labelCreatedOnly = false;
    const isEnvoiLabel = label === 'Envoi' || label === 'Envoi partiel';
    if (!isRecupClonage) {
      try {
        const orderForShip = await Order.findById(orderId);
        if (orderForShip
            && orderForShip.status !== 'shipped'
            && orderForShip.status !== 'delivered'
            && orderForShip.status !== 'completed'
            && orderForShip.status !== 'cancelled'
            && orderForShip.status !== 'refunded') {
          const isClonage = orderForShip.orderType === 'exchange_cloning';
          const clonageReady = isClonage && orderForShip.cloningStatus === 'cloning_done' && isEnvoiLabel;
          // Seulement un ENVOI : un suivi « Retour » ne fait pas passer une commande payée en « étiquette créée ».
          const standardReady = !isClonage && isEnvoiLabel && (orderForShip.status === 'paid' || orderForShip.status === 'processing');

          if (clonageReady || standardReady) {
            if (standardReady) {
              // Étiquette créée ≠ colis parti. On NE passe PAS en « expédié » :
              // le bordereau existe mais le transporteur n'est pas encore passé.
              // L'admin confirmera l'expédition réelle via « Marquer expédié »
              // (c'est CE moment qui déclenche l'email client + le délai retour 30j).
              orderForShip.status = 'label_created';
              orderForShip._statusChangeNote = 'Étiquette créée — en attente de remise au transporteur';
              labelCreatedOnly = true;
            } else {
              orderForShip.status = 'shipped';
              if (!orderForShip.cloningDates) orderForShip.cloningDates = {};
              orderForShip.cloningDates.shippedToClientAt = new Date();
              orderForShip._statusChangeNote = 'Expédition ajoutée — statut mis à jour automatiquement';
            }
            orderForShip._statusChangedBy = adminEmail;
            await orderForShip.save();
            autoShipped = true;
          }
        }
      } catch (shipErr) {
        console.error('[auto-ship] Erreur auto-ship:', shipErr && shipErr.message ? shipErr.message : shipErr);
      }
    }

    const successMsg = cloningEmailSent
      ? 'Suivi ajouté. Étiquette envoyée au client par email. Statut clonage mis à jour.'
      : labelCreatedOnly
        ? (clientNotifieSuivi
          // Le message disait « Le client n'est PAS encore notifié » alors que l'e-mail de suivi venait de partir.
          ? 'Étiquette créée ✓ — le client a reçu le numéro de suivi par e-mail. La commande passera en « Expédiée » quand tu cliqueras sur « Marquer expédié » (transporteur passé).'
          : 'Étiquette créée ✓ — la commande passera en « Expédiée » quand tu cliqueras sur « Marquer expédié » (transporteur passé). Le client n\'est PAS encore notifié.')
        : autoShipped
        ? 'Suivi ajouté. Commande marquée comme expédiée automatiquement.'
        : isRecupClonage
          ? (documentData ? 'Suivi ajouté avec document. Statut clonage mis à jour.' : 'Suivi ajouté. Statut clonage mis à jour.')
          : (documentData ? 'Suivi ajouté avec document.' : 'Suivi ajouté.');

    req.session.adminOrderSuccess = successMsg;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: successMsg, data: { orderId } });
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

async function getAdminShipmentDocument(req, res, next) {
  try {
    const { orderId, shipmentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(shipmentId)) {
      return res.status(404).send('Document introuvable.');
    }

    // Use MongoDB native projection to bypass Mongoose select:false on nested subdocs
    const order = await Order.collection.findOne(
      { _id: new mongoose.Types.ObjectId(orderId) },
      { projection: { shipments: 1 } }
    );
    if (!order) return res.status(404).send('Commande introuvable.');

    const shipment = Array.isArray(order.shipments)
      ? order.shipments.find((s) => s && String(s._id) === String(shipmentId))
      : null;

    if (!shipment || !shipment.document) {
      return res.status(404).send('Document introuvable.');
    }

    const action = req.query.action || 'view';
    const disposition = action === 'download' ? 'attachment' : 'inline';
    const filename = shipment.document.originalName || 'document.pdf';

    // Try to serve from MongoDB fileData first, fallback to disk for legacy files
    let fileBuffer = shipment.document.fileData
      ? (shipment.document.fileData.buffer || shipment.document.fileData)
      : null;
    if (!fileBuffer && shipment.document.storedPath && fs.existsSync(shipment.document.storedPath)) {
      fileBuffer = fs.readFileSync(shipment.document.storedPath);
    }

    if (!fileBuffer) {
      return res.status(404).send('Fichier introuvable sur le serveur.');
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    return res.send(fileBuffer);
  } catch (err) {
    return next(err);
  }
}

/* ──────────────────────────────────────────────────────────────────
 * Remboursements et avoirs (commandes)
 * ────────────────────────────────────────────────────────────────── */

async function postAdminRefundOrder(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId } = req.params;

    if (!dbConnected) {
      req.session.adminOrderError = 'La base de données n’est pas disponible.';
      return res.redirect('/admin/commandes');
    }
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    const adminEmail = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email)
      : 'admin';

    /* Parsing du formulaire — montant en EUR avec virgule possible */
    const rawAmount = getTrimmedString(req.body.amount).replace(/\s/g, '').replace(',', '.');
    const amountFloat = Number.parseFloat(rawAmount);
    const amountCents = Number.isFinite(amountFloat) ? Math.round(amountFloat * 100) : NaN;

    const method = getTrimmedString(req.body.method);
    const reason = getTrimmedString(req.body.reason);
    const notes = getTrimmedString(req.body.notes);
    const generateCreditNote = req.body.generateCreditNote === 'on' || req.body.generateCreditNote === 'true' || req.body.generateCreditNote === '1';
    const sendEmail = req.body.sendEmail === 'on' || req.body.sendEmail === 'true' || req.body.sendEmail === '1';

    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      req.session.adminOrderError = 'Montant invalide. Saisis un montant en euros (ex : 12,50).';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const refundService = require('../services/refundService');
    const result = await refundService.processOrderRefund({
      orderId,
      amountCents,
      method,
      reason,
      notes,
      generateCreditNote,
      sendEmail,
      adminEmail,
    });

    if (!result.ok) {
      console.error(`[admin-refund] Échec pour commande ${orderId} :`, result.errorCode, result.error);
      req.session.adminOrderError = result.error || 'Le remboursement a échoué.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: result.error, errorCode: result.errorCode });
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const cnPart = result.creditNote && result.creditNote.number ? ` Avoir ${result.creditNote.number} généré.` : '';
    const emailPart = sendEmail && !result.actionManuelle ? ' Email client envoyé.' : '';
    req.session.adminOrderSuccess = result.actionManuelle
      ? `Remboursement de ${(amountCents / 100).toFixed(2)} € ENREGISTRÉ mais PAS effectué chez ${result.refund.method} : à faire dans son portail. Aucun e-mail envoyé au client.${cnPart}`
      : `Remboursement de ${(amountCents / 100).toFixed(2)} € émis via ${result.refund.method}.${cnPart}${emailPart}`;
    if (wantsJsonResponse(req)) {
      return res.json({
        ok: true,
        message: req.session.adminOrderSuccess,
        data: { refund: { amountCents, method: result.refund.method }, creditNote: result.creditNote ? { number: result.creditNote.number } : null },
      });
    }
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /admin/commandes/:orderId/avoir — créer un avoir SANS remboursement.
 *
 * Pour les remboursements faits hors du site (virement, geste commercial) :
 * l'avoir est le document comptable, l'argent part par ailleurs. Rien n'est
 * envoyé à Mollie, aucun remboursement n'est enregistré, le statut de la
 * commande ne bouge pas et le client ne reçoit pas d'e-mail.
 */
async function postAdminCreateCreditNote(req, res, next) {
  try {
    if (mongoose.connection.readyState !== 1) {
      req.session.adminOrderError = 'La base de données n’est pas disponible.';
      return res.redirect('/admin/commandes');
    }
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    const echec = (message) => {
      req.session.adminOrderError = message;
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: message });
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    };

    const rawAmount = getTrimmedString(req.body.amount).replace(/\s/g, '').replace(',', '.');
    const amountFloat = Number.parseFloat(rawAmount);
    const amountCents = Number.isFinite(amountFloat) ? Math.round(amountFloat * 100) : NaN;
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      return echec('Montant invalide. Saisis un montant en euros (ex : 12,50).');
    }

    const adminEmail = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email)
      : 'admin';

    const refundService = require('../services/refundService');
    const result = await refundService.createStandaloneCreditNote({
      orderId,
      amountCents,
      reason: getTrimmedString(req.body.reason),
      notes: getTrimmedString(req.body.notes),
      adminEmail,
    });

    if (!result.ok) {
      console.error(`[admin-avoir] Échec pour commande ${orderId} :`, result.errorCode, result.error);
      return echec(result.error || 'La création de l’avoir a échoué.');
    }

    req.session.adminOrderSuccess = `Avoir ${result.creditNote.number} créé pour ${(amountCents / 100).toFixed(2)} €. Aucun remboursement n’a été émis par le site.`;
    if (wantsJsonResponse(req)) {
      return res.json({
        ok: true,
        message: req.session.adminOrderSuccess,
        data: { creditNote: { number: result.creditNote.number, totalCents: amountCents } },
      });
    }
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

/* Remboursement de la CONSIGNE (caution hors-TVA) au retour du core.
 * Distinct du remboursement commercial : pas d'avoir TVA, ne change pas le
 * statut commande. Montant non saisissable — c'est toujours la caution
 * encaissée restante (anti-erreur). Validation manuelle par l'admin. */
async function postAdminRefundConsigne(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId } = req.params;

    if (!dbConnected) {
      req.session.adminOrderError = 'La base de données n’est pas disponible.';
      return res.redirect('/admin/commandes');
    }
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    const adminEmail = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email)
      : 'admin';

    /* Notification client activée par défaut, désactivable via sendEmail=off. */
    const sendEmail = !(req.body.sendEmail === 'off' || req.body.sendEmail === 'false' || req.body.sendEmail === '0');

    const refundService = require('../services/refundService');
    const result = await refundService.processConsigneRefund({ orderId, adminEmail, sendEmail });

    if (!result.ok) {
      console.error(`[admin-consigne-refund] Échec pour commande ${orderId} :`, result.errorCode, result.error);
      req.session.adminOrderError = result.error || 'Le remboursement de la consigne a échoué.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: result.error, errorCode: result.errorCode });
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const methodLabel = result.method === 'mollie' ? 'Mollie (automatique)' : 'manuel (virement à effectuer)';
    const emailPart = sendEmail ? ' Email client envoyé.' : '';
    req.session.adminOrderSuccess = `Consigne de ${(result.amountCents / 100).toFixed(2)} € remboursée via ${methodLabel}.${emailPart}`;
    if (wantsJsonResponse(req)) {
      return res.json({
        ok: true,
        message: req.session.adminOrderSuccess,
        data: { amountCents: result.amountCents, method: result.method, providerRefundId: result.providerRefundId || '' },
      });
    }
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

async function getAdminOrderCreditNotePdf(req, res, next) {
  try {
    const { orderId, creditNoteNumber } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).send('Commande introuvable.');
    }

    /* Bypass select:false sur pdfData via requête native */
    const orderDoc = await Order.collection.findOne(
      { _id: new mongoose.Types.ObjectId(orderId) },
      { projection: { creditNotes: 1, number: 1 } }
    );
    if (!orderDoc) return res.status(404).send('Commande introuvable.');

    const cn = Array.isArray(orderDoc.creditNotes)
      ? orderDoc.creditNotes.find((c) => c && String(c.number) === String(creditNoteNumber))
      : null;
    if (!cn) return res.status(404).send('Avoir introuvable.');

    let buffer = cn.pdfData ? (cn.pdfData.buffer || cn.pdfData) : null;

    /* Fallback : régénération à la volée si le buffer manque */
    if (!buffer || !buffer.length) {
      const Order = require('../models/Order');
      const User = require('../models/User');
      const { buildCreditNotePdfBuffer } = require('../services/creditNotePdf');
      const full = await Order.findById(orderId).lean();
      const user = full && full.userId ? await User.findById(full.userId).lean() : null;
      const refund = full && Array.isArray(full.refunds) && Number.isInteger(cn.refundIndex)
        ? full.refunds[cn.refundIndex]
        : null;
      buffer = await buildCreditNotePdfBuffer({ order: full, user, creditNote: cn, refund });
    }

    if (!buffer || !buffer.length) {
      return res.status(404).send('PDF d’avoir introuvable.');
    }

    const action = req.query.action || 'view';
    const disposition = action === 'download' ? 'attachment' : 'inline';
    const filename = `Avoir-${cn.number}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    return next(err);
  }
}

async function postAdminUploadOrderDocument(req, res, next) {
  try {
    const { orderId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.redirect('/admin/commandes');

    const existing = await Order.findById(orderId).select('_id number').lean();
    if (!existing) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    if (req.uploadError) {
      req.session.adminOrderError = req.uploadError;
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    if (!req.file || !req.file.buffer) {
      req.session.adminOrderError = 'Veuillez sélectionner un fichier PDF.';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const docType = getTrimmedString(req.body.docType) || 'autre';
    const allowedTypes = ['etiquette_envoi', 'bon_retour', 'recuperation_clonage', 'facture', 'bon_commande', 'autre'];
    const safeDocType = allowedTypes.includes(docType) ? docType : 'autre';
    const note = getTrimmedString(req.body.note);
    const stampDocument = req.body.stampDocument === 'on' || req.body.stampDocument === 'true' || req.body.stampDocument === '1';

    const adminEmail = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email)
      : 'admin';
    const adminUserId = req.session && req.session.admin && req.session.admin.adminUserId
      ? req.session.admin.adminUserId
      : null;

    let pdfBytes = req.file.buffer;
    let stamped = false;

    if (stampDocument) {
      try {
        const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
        const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
        const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
        const pages = pdfDoc.getPages();
        const stampText = `Commande ${existing.number}`;
        const fontSize = 10;

        for (const page of pages) {
          const { width } = page.getSize();
          const textWidth = helveticaBold.widthOfTextAtSize(stampText, fontSize);
          page.drawText(stampText, {
            x: width - textWidth - 15,
            y: 15,
            size: fontSize,
            font: helveticaBold,
            color: rgb(0.3, 0.3, 0.3),
          });
        }

        pdfBytes = await pdfDoc.save();
        stamped = true;
      } catch (stampErr) {
        console.warn('PDF stamp failed, saving original:', stampErr && stampErr.message ? stampErr.message : stampErr);
      }
    }

    // Store file data in MongoDB instead of disk (Render has ephemeral filesystem)
    const fileBuffer = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);

    await Order.findByIdAndUpdate(orderId, {
      $push: {
        documents: {
          docType: safeDocType,
          originalName: req.file.originalname || 'document.pdf',
          storedName: '',
          storedPath: '',
          mimeType: 'application/pdf',
          sizeBytes: fileBuffer.length,
          stamped,
          fileData: fileBuffer,
          note,
          uploadedAt: new Date(),
          uploadedBy: adminUserId && mongoose.Types.ObjectId.isValid(adminUserId) ? adminUserId : null,
          uploadedByName: adminEmail,
        },
      },
    });

    // ─── Auto-advance clonage if recuperation_clonage uploaded ───
    let emailSent = false;
    if (safeDocType === 'recuperation_clonage') {
      try {
        const orderForClonage = await Order.findById(orderId);
        if (orderForClonage && orderForClonage.orderType === 'exchange_cloning' && orderForClonage.cloningStatus === 'pending_label') {
          orderForClonage.cloningStatus = 'label_sent';
          orderForClonage._statusChangedBy = adminEmail;
          orderForClonage._statusChangeNote = 'Étiquette de récupération uploadée';
          await orderForClonage.save();

          // Send email to client with the PDF attached
          try {
            const clientUser = orderForClonage.userId ? await User.findById(orderForClonage.userId).lean() : null;
            if (clientUser && clientUser.email) {
              const { sendCloningLabelEmail } = require('../services/emailService');
              await sendCloningLabelEmail({
                order: orderForClonage.toObject ? orderForClonage.toObject() : orderForClonage,
                user: clientUser,
                labelPdfBuffer: Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes),
              });
              smsService.sendCloningStepSms({ order: orderForClonage.toObject ? orderForClonage.toObject() : orderForClonage, user: clientUser, step: 'label_sent' }).catch(() => {});
              emailSent = true;
            }
          } catch (emailErr) {
            console.error('[clonage-label] Erreur envoi email:', emailErr && emailErr.message ? emailErr.message : emailErr);
          }
        }
      } catch (clonageErr) {
        console.error('[clonage-label] Erreur auto-advance:', clonageErr && clonageErr.message ? clonageErr.message : clonageErr);
      }
    }

    const successMsg = emailSent
      ? 'Document ajouté. Étiquette envoyée au client par email.'
      : safeDocType === 'recuperation_clonage'
        ? 'Document ajouté. Statut clonage mis à jour.'
        : 'Document ajouté.';

    req.session.adminOrderSuccess = successMsg;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: successMsg });
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

async function getAdminOrderDocument(req, res, next) {
  try {
    const { orderId, docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(docId)) {
      return res.status(404).send('Document introuvable.');
    }

    // Use MongoDB native projection to bypass Mongoose select:false on nested subdocs
    const order = await Order.collection.findOne(
      { _id: new mongoose.Types.ObjectId(orderId) },
      { projection: { documents: 1 } }
    );
    if (!order) return res.status(404).send('Commande introuvable.');

    const doc = Array.isArray(order.documents)
      ? order.documents.find((d) => d && String(d._id) === String(docId))
      : null;

    if (!doc) return res.status(404).send('Document introuvable.');

    let fileBuffer = doc.fileData
      ? (doc.fileData.buffer || doc.fileData)
      : null;
    if (!fileBuffer && doc.storedPath && fs.existsSync(doc.storedPath)) {
      fileBuffer = fs.readFileSync(doc.storedPath);
    }
    if (!fileBuffer) return res.status(404).send('Fichier introuvable sur le serveur.');

    const filename = doc.originalName || 'document.pdf';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    return res.send(fileBuffer);
  } catch (err) {
    return next(err);
  }
}

async function getAdminOrderDocumentDownload(req, res, next) {
  try {
    const { orderId, docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(docId)) {
      return res.status(404).send('Document introuvable.');
    }

    // Use MongoDB native projection to bypass Mongoose select:false on nested subdocs
    const order = await Order.collection.findOne(
      { _id: new mongoose.Types.ObjectId(orderId) },
      { projection: { documents: 1 } }
    );
    if (!order) return res.status(404).send('Commande introuvable.');

    const doc = Array.isArray(order.documents)
      ? order.documents.find((d) => d && String(d._id) === String(docId))
      : null;

    if (!doc) return res.status(404).send('Document introuvable.');

    let fileBuffer = doc.fileData
      ? (doc.fileData.buffer || doc.fileData)
      : null;
    if (!fileBuffer && doc.storedPath && fs.existsSync(doc.storedPath)) {
      fileBuffer = fs.readFileSync(doc.storedPath);
    }
    if (!fileBuffer) return res.status(404).send('Fichier introuvable sur le serveur.');

    const filename = doc.originalName || 'document.pdf';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(fileBuffer);
  } catch (err) {
    return next(err);
  }
}

async function postAdminDeleteOrderDocument(req, res, next) {
  try {
    const { orderId, docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(docId)) {
      return res.redirect('/admin/commandes');
    }

    const order = await Order.findById(orderId).select('documents').lean();
    if (!order) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    const doc = Array.isArray(order.documents)
      ? order.documents.find((d) => d && String(d._id) === String(docId))
      : null;

    if (!doc) {
      req.session.adminOrderError = 'Document introuvable.';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    // Delete legacy file from disk if it exists
    if (doc.storedPath && fs.existsSync(doc.storedPath)) {
      try {
        fs.unlinkSync(doc.storedPath);
      } catch (unlinkErr) {
        console.warn('Failed to delete document file:', unlinkErr && unlinkErr.message ? unlinkErr.message : unlinkErr);
      }
    }

    // Remove document entry from MongoDB (fileData is removed with it)
    await Order.findByIdAndUpdate(orderId, {
      $pull: { documents: { _id: doc._id } },
    });

    req.session.adminOrderSuccess = 'Document supprimé.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Document supprimé.' });
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

function getAdminActorLabel(req) {
  if (req && req.session && req.session.admin && typeof req.session.admin.email === 'string' && req.session.admin.email) {
    return String(req.session.admin.email);
  }
  const id = getAdminUserIdFromRequest(req);
  return id ? String(id) : 'admin';
}

/**
 * Retourne l'URL de redirection après une action sur une commande.
 * Priorité : body.returnTo → header Referer → fallback.
 * N'autorise que les URL commençant par /admin pour éviter les open redirects.
 */
function getOrderActionReturnTo(req, fallback = '/admin/commandes') {
  const fromBody = getSafeAdminReturnTo(req.body && req.body.returnTo, '');
  if (fromBody) return fromBody;
  const ref = req && typeof req.get === 'function' ? req.get('Referer') || '' : '';
  if (ref) {
    try {
      const u = new URL(ref);
      const path = u.pathname + (u.search || '');
      const safe = getSafeAdminReturnTo(path, '');
      if (safe) return safe;
    } catch (_) { /* ignore */ }
  }
  return fallback;
}

/**
 * Soft-delete : envoie la commande à la corbeille.
 * Réversible via postAdminRestoreOrder pendant 30 jours,
 * purgée automatiquement par le cron purgeTrashedOrders.
 */
async function postAdminDeleteOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const returnTo = getOrderActionReturnTo(req, '/admin/commandes');

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.redirect(returnTo);
    }

    const order = await Order.findById(orderId).select('number deletedAt').lean();
    if (!order) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect(returnTo);
    }

    if (order.deletedAt) {
      req.session.adminOrderError = 'Commande déjà dans la corbeille.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, message: 'Commande déjà dans la corbeille.' });
      return res.redirect(returnTo);
    }

    await Order.findByIdAndUpdate(orderId, {
      $set: {
        deletedAt: new Date(),
        deletedBy: getAdminActorLabel(req),
        deleteReason: typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '',
        // Une commande dans la corbeille ne peut plus être "archivée" en parallèle
        archived: false,
        archivedAt: null,
      },
    });

    req.session.adminOrderSuccess = `Commande ${order.number || ''} envoyée à la corbeille (purge automatique dans 30 jours).`;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Commande envoyée à la corbeille.' });
    return res.redirect(returnTo);
  } catch (err) {
    return next(err);
  }
}

/**
 * Hard-delete : suppression définitive en BDD, IRRÉVERSIBLE.
 * N'est autorisée que sur les commandes déjà dans la corbeille (deletedAt set).
 */
async function postAdminHardDeleteOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    // Fallback corbeille : la page détail n'existera plus après la suppression.
    const requestedReturnTo = getOrderActionReturnTo(req, '/admin/commandes?view=trash');
    // Si le referer pointe vers le détail de la commande qu'on vient de supprimer,
    // on retourne à la corbeille (page inaccessible).
    const returnTo = requestedReturnTo.includes(`/admin/commandes/${orderId}`)
      ? '/admin/commandes?view=trash'
      : requestedReturnTo;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.redirect(returnTo);
    }

    const order = await Order.findById(orderId).select('documents number deletedAt').lean();
    if (!order) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect(returnTo);
    }

    if (!order.deletedAt) {
      req.session.adminOrderError = 'La commande doit être envoyée à la corbeille avant suppression définitive.';
      if (wantsJsonResponse(req)) {
        return res.status(400).json({ ok: false, message: 'Envoyez la commande à la corbeille avant suppression définitive.' });
      }
      return res.redirect(requestedReturnTo);
    }

    // Nettoyage des fichiers documents attachés sur le disque
    if (Array.isArray(order.documents)) {
      for (const doc of order.documents) {
        if (doc && doc.storedPath && fs.existsSync(doc.storedPath)) {
          try {
            fs.unlinkSync(doc.storedPath);
          } catch (unlinkErr) {
            console.warn('Failed to delete order document file:', unlinkErr && unlinkErr.message ? unlinkErr.message : unlinkErr);
          }
        }
      }
    }

    await Order.findByIdAndDelete(orderId);

    console.log(`[admin] Hard delete commande ${order.number || orderId} par ${getAdminActorLabel(req)}`);

    req.session.adminOrderSuccess = `Commande ${order.number || ''} supprimée définitivement.`;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Commande supprimée définitivement.', data: { deletedIds: [String(orderId)] } });
    return res.redirect(returnTo);
  } catch (err) {
    return next(err);
  }
}

/**
 * Restaure une commande depuis la corbeille.
 */
async function postAdminRestoreOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const returnTo = getOrderActionReturnTo(req, '/admin/commandes?view=trash');

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.redirect(returnTo);
    }

    const order = await Order.findById(orderId).select('number deletedAt').lean();
    if (!order) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect(returnTo);
    }

    if (!order.deletedAt) {
      req.session.adminOrderError = 'Cette commande n\'est pas dans la corbeille.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, message: 'Commande non supprimée.' });
      return res.redirect(returnTo);
    }

    await Order.findByIdAndUpdate(orderId, {
      $set: {
        deletedAt: null,
        deletedBy: '',
        deleteReason: '',
      },
    });

    req.session.adminOrderSuccess = `Commande ${order.number || ''} restaurée.`;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Commande restaurée.' });
    return res.redirect(returnTo);
  } catch (err) {
    return next(err);
  }
}

/**
 * Archive une commande : la masque de la liste principale et l'exclut des statistiques.
 */
async function postAdminArchiveOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const returnTo = getOrderActionReturnTo(req, '/admin/commandes');

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.redirect(returnTo);
    }

    const order = await Order.findById(orderId).select('number archived deletedAt').lean();
    if (!order) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect(returnTo);
    }

    if (order.deletedAt) {
      req.session.adminOrderError = 'Impossible d\'archiver une commande qui est dans la corbeille.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, message: 'Commande dans la corbeille.' });
      return res.redirect(returnTo);
    }

    if (order.archived) {
      req.session.adminOrderError = 'Commande déjà archivée.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, message: 'Commande déjà archivée.' });
      return res.redirect(returnTo);
    }

    await Order.findByIdAndUpdate(orderId, {
      $set: {
        archived: true,
        archivedAt: new Date(),
        archivedBy: getAdminActorLabel(req),
      },
    });

    req.session.adminOrderSuccess = `Commande ${order.number || ''} archivée.`;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Commande archivée.' });
    return res.redirect(returnTo);
  } catch (err) {
    return next(err);
  }
}

/**
 * Désarchive une commande.
 */
async function postAdminUnarchiveOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const returnTo = getOrderActionReturnTo(req, '/admin/commandes?view=archived');

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.redirect(returnTo);
    }

    const order = await Order.findById(orderId).select('number archived').lean();
    if (!order) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect(returnTo);
    }

    if (!order.archived) {
      req.session.adminOrderError = 'Cette commande n\'est pas archivée.';
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, message: 'Commande non archivée.' });
      return res.redirect(returnTo);
    }

    await Order.findByIdAndUpdate(orderId, {
      $set: {
        archived: false,
        archivedAt: null,
        archivedBy: '',
      },
    });

    req.session.adminOrderSuccess = `Commande ${order.number || ''} désarchivée.`;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Commande désarchivée.' });
    return res.redirect(returnTo);
  } catch (err) {
    return next(err);
  }
}

async function postAdminBulkDeleteOrders(req, res, next) {
  try {
    const rawIds = req.body && req.body.orderIds;
    const ids = Array.isArray(rawIds) ? rawIds : (rawIds ? [rawIds] : []);
    const uniqueIds = Array.from(new Set(ids.map((v) => String(v).trim()).filter(Boolean)));

    if (!uniqueIds.length) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: 'Aucune commande sélectionnée.' });
      req.session.adminOrderError = 'Aucune commande sélectionnée.';
      return res.redirect('/admin/commandes');
    }

    const validIds = uniqueIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!validIds.length) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: 'Sélection invalide.' });
      req.session.adminOrderError = 'Sélection invalide.';
      return res.redirect('/admin/commandes');
    }

    const orders = await Order.find({ _id: { $in: validIds } }).select('_id documents').lean();

    if (!orders.length) {
      if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Aucune commande trouvée.' });
      req.session.adminOrderError = 'Aucune commande trouvée.';
      return res.redirect('/admin/commandes');
    }

    for (const order of orders) {
      if (!Array.isArray(order.documents)) continue;
      for (const doc of order.documents) {
        if (doc && doc.storedPath && fs.existsSync(doc.storedPath)) {
          try {
            fs.unlinkSync(doc.storedPath);
          } catch (unlinkErr) {
            console.warn('Failed to delete order document file:', unlinkErr && unlinkErr.message ? unlinkErr.message : unlinkErr);
          }
        }
      }
    }

    const deletedIds = orders.map((o) => String(o._id));
    const result = await Order.deleteMany({ _id: { $in: deletedIds } });
    const deletedCount = Number.isFinite(result && result.deletedCount) ? result.deletedCount : 0;

    req.session.adminOrderSuccess = `${deletedCount} commande(s) supprimée(s).`;
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: `${deletedCount} commande(s) supprimée(s).`, data: { deletedIds, deletedCount } });
    return res.redirect('/admin/commandes');
  } catch (err) {
    return next(err);
  }
}

async function postAdminDeleteOrderShipment(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { orderId, shipmentId } = req.params;

    if (!dbConnected) return res.redirect('/admin/commandes');
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.redirect('/admin/commandes');
    if (!mongoose.Types.ObjectId.isValid(shipmentId)) {
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    const existing = await Order.findById(orderId).select('_id shipments').lean();
    if (!existing) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    const hasShipment = Array.isArray(existing.shipments)
      ? existing.shipments.some((s) => s && String(s._id) === String(shipmentId))
      : false;

    if (!hasShipment) {
      req.session.adminOrderError = 'Suivi introuvable.';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    await Order.findByIdAndUpdate(orderId, {
      $pull: {
        shipments: { _id: new mongoose.Types.ObjectId(shipmentId) },
      },
    });

    req.session.adminOrderSuccess = 'Suivi supprimé.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Suivi supprimé.', data: { orderId, shipmentId } });
    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

/* Séparateur de milliers (« 41 248,50 € » au lieu de « 41248,50 € ») : affichage
   seulement — aucune de ces valeurs ne repart dans un champ de saisie. */
const FORMAT_EURO = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function formatEuro(totalCents) {
  if (!Number.isFinite(totalCents)) return '—';
  // Espace insécable normale : l'espace fine d'Intl (U+202F) disparaît presque après un « 1 ».
  return `${FORMAT_EURO.format(totalCents / 100).replace(/\u202f/g, '\u00a0')}\u00a0€`; // « € » jamais seul à la ligne
}

function formatDateTimeFR(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';

  const date = d.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  const time = d.toLocaleTimeString('fr-FR', {
    hour: '2-digit',
    minute: '2-digit',
  });

  return `${date} • ${time}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildStockQuery(stockKey) {
  const key = typeof stockKey === 'string' ? stockKey.trim() : '';
  if (key === 'in') return { inStock: true };
  if (key === 'out') return { inStock: false };
  // Même règle que la carte « Stock bas » du tableau de bord (lien direct depuis la carte).
  if (key === 'bas') return { stockQty: { $gte: 1, $lte: 2 }, isPublished: { $ne: false } };
  return {};
}

function buildSeoAssistantFormFromProduct(product) {
  const safeProduct = product || {};
  const galleryValue = Array.isArray(safeProduct.galleryUrls)
    ? safeProduct.galleryUrls.filter(Boolean).join('\n')
    : '';
  const faqsValue = Array.isArray(safeProduct.faqs)
    ? safeProduct.faqs
        .filter((f) => f && (f.question || f.answer))
        .map((f) => `${f.question || ''} | ${f.answer || ''}`.trim())
        .join('\n')
    : '';
  const compatibilityValue = Array.isArray(safeProduct.compatibility)
    ? safeProduct.compatibility
        .filter((c) => c && (c.make || c.model || c.years || c.engine))
        .map((c) => `${c.make || ''} | ${c.model || ''} | ${c.years || ''} | ${c.engine || ''}`.trim())
        .join('\n')
    : '';

  return {
    name: safeProduct.name || '',
    sku: safeProduct.sku || '',
    brand: safeProduct.brand || '',
    category: safeProduct.category || '',
    imageUrl: safeProduct.imageUrl || '',
    galleryUrls: galleryValue,
    shortDescription: safeProduct.shortDescription || '',
    description: safeProduct.description || '',
    faqs: faqsValue,
    compatibility: compatibilityValue,
    metaTitle: safeProduct.seo && safeProduct.seo.metaTitle ? safeProduct.seo.metaTitle : '',
    metaDescription: safeProduct.seo && safeProduct.seo.metaDescription ? safeProduct.seo.metaDescription : '',
  };
}

function computeCatalogSeoScore(product) {
  return buildProductSeoAssistant({
    form: buildSeoAssistantFormFromProduct(product),
    mode: 'catalog',
    productId: product && product._id ? String(product._id) : '',
  }).score;
}

function resolveAdminCatalogMongoSort(sortKey) {
  switch (sortKey) {
    case 'updated_asc':
      return { updatedAt: 1 };
    case 'category_asc':
      return { category: 1, name: 1 };
    case 'category_desc':
      return { category: -1, name: 1 };
    case 'name_asc':
      return { name: 1 };
    case 'name_desc':
      return { name: -1 };
    case 'price_asc':
      return { priceCents: 1 };
    case 'price_desc':
      return { priceCents: -1 };
    case 'stock_asc':
      return { stockQty: 1, name: 1 };
    case 'stock_desc':
      return { stockQty: -1, name: 1 };
    default:
      return { updatedAt: -1 };
  }
}

function parseStockQty(value) {
  if (typeof value !== 'string') {
    return { ok: true, qty: null };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: true, qty: null };
  }

  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, qty: null };
  }
  if (num < 0) {
    return { ok: false, qty: null };
  }
  if (!Number.isInteger(num)) {
    return { ok: false, qty: null };
  }

  return { ok: true, qty: num };
}

function formatPriceForInput(priceCents) {
  if (!Number.isFinite(priceCents)) return '';
  return (priceCents / 100).toFixed(2).replace('.', ',');
}

function parsePriceToCents(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const normalized = trimmed
    .replace(/€/g, '')
    .replace(/\s+/g, '')
    .replace(',', '.');

  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  if (num < 0) return null;

  return Math.round(num * 100);
}

function normalizePromoCode(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, '').trim().toUpperCase();
}

function isValidPromoCode(value) {
  if (!value) return false;
  return /^[A-Z0-9_-]{3,30}$/.test(value);
}

function parsePercent(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(',', '.');
  if (!trimmed) return null;
  const num = Number.parseFloat(trimmed);
  if (!Number.isFinite(num)) return null;
  if (num <= 0) return null;
  if (num > 100) return null;
  return Math.round(num * 100) / 100;
}

function parsePercentAllowZero(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(',', '.');
  if (!trimmed) return 0;
  const num = Number.parseFloat(trimmed);
  if (!Number.isFinite(num)) return null;
  if (num < 0) return null;
  if (num > 100) return null;
  return Math.round(num * 100) / 100;
}

function parseOptionalInt(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 1) return null;
  return n;
}

function clampInt(value, { min, max, fallback }) {
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function formatDateTimeLocal(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';

  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = d.getFullYear();
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const mi = pad(d.getMinutes());
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
}

function parseDateTimeLocal(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) return null;

  const yyyy = Number(m[1]);
  const mm = Number(m[2]);
  const dd = Number(m[3]);
  const hh = Number(m[4]);
  const mi = Number(m[5]);

  const d = new Date(yyyy, mm - 1, dd, hh, mi, 0, 0);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function getTrimmedString(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.trim();
}

/* ─── Documents techniques produit (PDF) ─────────────────────────────────
 * Sauvegarde les PDF uploadés (champ `technicalDoc`) dans le bucket gated
 * product_docs et renvoie les sous-documents { title, fileId, ... }. */
async function saveUploadedTechnicalDocs(req, productId) {
  const files = Array.isArray(req.technicalDocFiles) ? req.technicalDocFiles : [];
  const out = [];
  for (const f of files) {
    if (!f || !f.buffer || !f.buffer.length) continue;
    const original = String(f.originalname || 'document.pdf');
    const title = original.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim().slice(0, 160) || 'Document';
    const saved = await productDocStorage.saveBuffer({
      buffer: f.buffer,
      filename: original,
      mime: f.mimetype || 'application/pdf',
      metadata: { productId: productId ? String(productId) : '', title },
    });
    out.push({
      title,
      fileId: saved.id,
      filename: original.slice(0, 200),
      mime: f.mimetype || 'application/pdf',
      sizeBytes: saved.size || f.size || 0,
    });
  }
  return out;
}

/* Y a-t-il des changements de docs techniques à traiter dans cette requête ? */
function hasTechnicalDocInputs(req) {
  const b = req.body || {};
  if (Array.isArray(req.technicalDocFiles) && req.technicalDocFiles.length) return true;
  if (b.removeTechnicalDocs && String(b.removeTechnicalDocs).trim()) return true;
  return Object.keys(b).some((k) => k.indexOf('docTitle_') === 0);
}

/* Fusionne les docs existants avec : suppressions (removeTechnicalDocs = ids
 * séparés par des virgules/retours ligne), renommages (docTitle_<id>), et
 * nouveaux PDF uploadés. Supprime du stockage les fichiers retirés. */
async function applyTechnicalDocChanges(req, existingDocs, productId) {
  const b = req.body || {};
  const toRemove = new Set(
    String(b.removeTechnicalDocs || '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const kept = [];
  for (const d of (Array.isArray(existingDocs) ? existingDocs : [])) {
    const id = String(d._id || '');
    if (id && toRemove.has(id)) {
      if (d.fileId) { try { await productDocStorage.deleteFile(d.fileId); } catch (_) {} }
      continue;
    }
    const plain = (d.toObject ? d.toObject() : Object.assign({}, d));
    const newTitle = b['docTitle_' + id];
    if (typeof newTitle === 'string' && newTitle.trim()) plain.title = newTitle.trim().slice(0, 160);
    kept.push(plain);
  }
  const added = await saveUploadedTechnicalDocs(req, productId);
  return kept.concat(added);
}

function getRequiredProductContentError({ form, hasMainImage }) {
  const missing = [];

  if (!hasMainImage) missing.push('image principale');
  if (!getTrimmedString(form && form.specType)) missing.push('type');
  // Programmation : facultative (sans objet pour les moteurs).
  if (!getTrimmedString(form && form.badgeTopLeft)) missing.push('garantie');
  if (!getTrimmedString(form && form.badgeCondition)) missing.push('état');
  if (!getTrimmedString(form && form.shortDescription)) missing.push('résumé');
  if (!getTrimmedString(form && form.description)) missing.push('description');

  if (!missing.length) return null;

  return `Merci de renseigner les champs obligatoires des sections Médias et Description : ${missing.join(', ')}.`;
}

function formatOptionChoiceLines(choices) {
  return Array.isArray(choices)
    ? choices
        .filter((choice) => choice && choice.label)
        .map((choice) => {
          const label = getTrimmedString(choice.label);
          const price = Number.isFinite(choice.priceDeltaCents) ? choice.priceDeltaCents : 0;
          if (!label) return '';
          const cloning = choice.triggersCloning === true;
          const parts = [label];
          if (price > 0 || cloning) parts.push(price > 0 ? formatPriceForInput(price) : '0');
          if (cloning) parts.push('clonage');
          return parts.join(' | ');
        })
        .filter(Boolean)
        .join('\n')
    : '';
}

function parseOptionChoiceLines(value) {
  const lines = String(value || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const choices = [];
  for (const line of lines) {
    const parts = line.split('|').map((p) => p.trim());
    const label = getTrimmedString(parts[0]);
    const priceRaw = getTrimmedString(parts[1]);
    const flagsRaw = getTrimmedString(parts[2]);
    if (!label) continue;

    let priceDeltaCents = 0;
    if (priceRaw) {
      const parsed = parsePriceToCents(priceRaw);
      if (parsed === null) {
        return { ok: false, error: `Choix invalide : ${label}` };
      }
      priceDeltaCents = parsed;
    }

    const triggersCloning = flagsRaw.toLowerCase() === 'clonage';

    choices.push({ label, priceDeltaCents, triggersCloning });
  }

  return { ok: true, choices };
}

function parseProductOptionTemplatePayload(body) {
  const name = getTrimmedString(body && body.name);
  const key = getTrimmedString(body && body.key);
  const type = getTrimmedString(body && body.type) === 'text' ? 'text' : 'choice';
  const required = body && (body.required === 'on' || body.required === 'true');
  const placeholder = getTrimmedString(body && body.placeholder);
  const helpText = getTrimmedString(body && body.helpText);
  const priceDelta = getTrimmedString(body && body.priceDelta);

  if (!name) {
    return { ok: false, error: 'Merci de renseigner le nom de l’option.' };
  }

  const priceDeltaCents = priceDelta ? parsePriceToCents(priceDelta) : 0;
  if (priceDelta && priceDeltaCents === null) {
    return { ok: false, error: 'Le supplément de prix est invalide.' };
  }

  const parsedChoices = parseOptionChoiceLines(body && body.choicesText);
  if (!parsedChoices.ok) {
    return parsedChoices;
  }

  if (type === 'choice' && !parsedChoices.choices.length) {
    return { ok: false, error: 'Ajoutez au moins un choix pour une option de type liste.' };
  }

  const normalized = productOptions.normalizeProductOptions([
    {
      key,
      label: name,
      type,
      required,
      placeholder,
      helpText,
      priceDeltaCents: type === 'text' ? (priceDeltaCents || 0) : 0,
      choices: type === 'choice' ? parsedChoices.choices : [],
    },
  ]);

  const option = normalized.length ? normalized[0] : null;
  if (!option) {
    return { ok: false, error: 'Impossible de préparer cette option.' };
  }

  return {
    ok: true,
    option,
    templateData: {
      name: option.label,
      key: option.key,
      type: option.type,
      required: option.required,
      placeholder: option.placeholder,
      helpText: option.helpText,
      priceDeltaCents: option.type === 'text' ? option.priceDeltaCents : 0,
      choices: option.type === 'choice' ? option.choices : [],
    },
  };
}

async function listProductOptionTemplates({ includeInactive = true } = {}) {
  const query = includeInactive ? {} : { isActive: true };
  const templates = await ProductOptionTemplate.find(query)
    .sort({ isActive: -1, sortOrder: 1, name: 1, createdAt: 1 })
    .lean();

  return templates.map((template) => ({
    id: String(template._id),
    name: getTrimmedString(template.name),
    key: getTrimmedString(template.key),
    type: getTrimmedString(template.type) === 'text' ? 'text' : 'choice',
    required: template.required === true,
    placeholder: getTrimmedString(template.placeholder),
    helpText: getTrimmedString(template.helpText),
    priceDeltaCents: Number.isFinite(template.priceDeltaCents) ? template.priceDeltaCents : 0,
    priceDeltaLabel: formatPriceForInput(Number.isFinite(template.priceDeltaCents) ? template.priceDeltaCents : 0),
    choices: Array.isArray(template.choices)
      ? template.choices.map((choice) => ({
          key: getTrimmedString(choice && choice.key),
          label: getTrimmedString(choice && choice.label),
          priceDeltaCents: Number.isFinite(choice && choice.priceDeltaCents) ? choice.priceDeltaCents : 0,
          priceDeltaLabel: formatPriceForInput(Number.isFinite(choice && choice.priceDeltaCents) ? choice.priceDeltaCents : 0),
        }))
      : [],
    choicesText: formatOptionChoiceLines(Array.isArray(template.choices) ? template.choices : []),
    isActive: template.isActive !== false,
    updatedAtLabel: formatDateTimeFR(template.updatedAt),
  }));
}

function extractProductOptionTemplateObjectIds(options) {
  return productOptions
    .extractOptionTemplateIds(options)
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
}

function formatCompatibilityLines(items) {
  return Array.isArray(items)
    ? items
        .map((item) => {
          const make = getTrimmedString(item && item.make);
          const model = getTrimmedString(item && item.model);
          const years = getTrimmedString(item && item.years);
          const engine = getTrimmedString(item && item.engine);
          const kw = Number(item && item.kw) || 0;
          const ch = Number(item && item.ch) || 0;
          if (!make && !model && !years && !engine) return '';
          const base = `${make} | ${model} | ${years} | ${engine}`;
          return (kw || ch) ? `${base} | ${kw || ''} | ${ch || ''}` : base.trim();
        })
        .filter(Boolean)
        .join('\n')
    : '';
}

function formatFaqLines(items) {
  return Array.isArray(items)
    ? items
        .map((item) => {
          const question = getTrimmedString(item && item.question);
          const answer = getTrimmedString(item && item.answer);
          if (!question && !answer) return '';
          return `${question} | ${answer}`.trim();
        })
        .filter(Boolean)
        .join('\n')
    : '';
}

function formatStepLines(items) {
  return Array.isArray(items)
    ? items
        .map((item) => {
          const title = getTrimmedString(item && item.title);
          const description = getTrimmedString(item && item.description);
          if (!title && !description) return '';
          return `${title}: ${description}`.trim();
        })
        .filter(Boolean)
        .join('\n')
    : '';
}

function buildGeneratedProductDraftResponse(draft) {
  const safeDraft = draft && typeof draft === 'object' ? draft : {};
  const options = Array.isArray(safeDraft.options) ? safeDraft.options : [];
  return {
    name: getTrimmedString(safeDraft.name),
    slug: getTrimmedString(safeDraft.slug),
    brand: getTrimmedString(safeDraft.brand),
    category: getTrimmedString(safeDraft.category),
    shippingDelayText: getTrimmedString(safeDraft.shippingDelayText),
    specType: getTrimmedString(safeDraft.specType),
    specProgrammation: getTrimmedString(safeDraft.specProgrammation),
    badgeTopLeft: getTrimmedString(safeDraft.badgeTopLeft),
    badgeCondition: getTrimmedString(safeDraft.badgeCondition),
    shortDescription: getTrimmedString(safeDraft.shortDescription),
    description: getTrimmedString(safeDraft.description),
    compatibleReferences: Array.isArray(safeDraft.compatibleReferences)
      ? safeDraft.compatibleReferences.filter(Boolean).join('\n')
      : '',
    compatibility: formatCompatibilityLines(safeDraft.compatibility),
    faqs: formatFaqLines(safeDraft.faqs),
    reconditioningSteps: formatStepLines(safeDraft.reconditioningSteps),
    optionsJson: options.length ? JSON.stringify(options, null, 2) : '',
    metaTitle: getTrimmedString(safeDraft.metaTitle),
    metaDescription: getTrimmedString(safeDraft.metaDescription),
    warnings: Array.isArray(safeDraft.warnings) ? safeDraft.warnings.filter(Boolean) : [],
  };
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

function countWords(value) {
  const plain = stripMarkdown(stripHtml(value));
  if (!plain) return 0;
  return plain.split(/\s+/).filter(Boolean).length;
}

function buildProductSeoAssistant({ form, mode, productId } = {}) {
  const siteName = brand.NAME;
  const baseUrl = getSiteUrlFromEnv();

  const name = getTrimmedString(form && form.name);
  const productBrand = getTrimmedString(form && form.brand);
  const sku = getTrimmedString(form && form.sku);
  const category = getTrimmedString(form && form.category);

  const metaTitle = normalizeMetaText(getTrimmedString(form && form.metaTitle));
  const metaDescription = normalizeMetaText(getTrimmedString(form && form.metaDescription));

  const imageUrl = getTrimmedString(form && form.imageUrl);
  const galleryUrlsText = typeof (form && form.galleryUrls) === 'string' ? form.galleryUrls : '';
  const galleryCount = parseLinesToArray(galleryUrlsText).length + (imageUrl ? 1 : 0);

  const shortDescription = getTrimmedString(form && form.shortDescription);
  const description = getTrimmedString(form && form.description);
  const contentText = shortDescription || description;
  const words = countWords(description || shortDescription);

  const faqsText = typeof (form && form.faqs) === 'string' ? form.faqs : '';
  const faqCount = parseLinesToArray(faqsText)
    .filter((l) => l.includes('|'))
    .length;

  const compatibilityText = typeof (form && form.compatibility) === 'string' ? form.compatibility : '';
  const compatCount = parseLinesToArray(compatibilityText)
    .filter((l) => l.includes('|'))
    .length;

  const slugInput = getTrimmedString(form && form.slug);
  const urlStubSlug = slugify(slugInput || name) || 'produit';
  const urlPath = `/product/${encodeURIComponent(urlStubSlug)}/`;
  const url = baseUrl ? `${baseUrl}${urlPath}` : urlPath;

  const autoTitle = `${name || siteName}${productBrand ? ` - ${productBrand}` : ''}${sku ? ` (Réf ${sku})` : ''} | ${siteName}`.trim();
  const finalTitle = metaTitle || autoTitle;

  const fallbackDesc = truncateText(stripMarkdown(stripHtml(contentText)), 160);
  const finalDescription = metaDescription || fallbackDesc;

  const metaTitleLen = finalTitle.length;
  const metaDescLen = finalDescription.length;

  const hasRef = Boolean(sku) || /\b[A-Z0-9]{5,}\b/.test(String(name || ''));

  const checks = [];
  checks.push({
    key: 'name',
    label: 'Nom du produit',
    ok: Boolean(name),
    detail: name ? '' : 'Ajoutez un nom clair (idéalement avec la référence OEM).',
    weight: 20,
  });
  checks.push({
    key: 'brand',
    label: 'Marque',
    ok: Boolean(productBrand),
    detail: productBrand ? '' : 'Ajoutez la marque (Volkswagen, Audi…).',
    weight: 5,
  });
  checks.push({
    key: 'category',
    label: 'Catégorie',
    ok: Boolean(category),
    detail: category ? '' : 'Choisissez une catégorie.',
    weight: 5,
  });
  checks.push({
    key: 'ref',
    label: 'Référence (SKU / OEM) présente',
    ok: hasRef,
    detail: hasRef ? '' : 'Ajoutez un SKU ou une référence OEM dans le nom.',
    weight: 8,
  });
  checks.push({
    key: 'metaTitle',
    label: 'Meta title (50–60 caractères)',
    ok: metaTitleLen >= 45 && metaTitleLen <= 65,
    detail: metaTitle ? `Longueur actuelle : ${metaTitleLen}` : `Auto : ${metaTitleLen} (vous pouvez optimiser)`,
    weight: 10,
  });
  checks.push({
    key: 'metaDescription',
    label: 'Meta description (120–160 caractères)',
    ok: metaDescLen >= 110 && metaDescLen <= 170,
    detail: metaDescription ? `Longueur actuelle : ${metaDescLen}` : `Auto : ${metaDescLen} (vous pouvez optimiser)`,
    weight: 10,
  });
  checks.push({
    key: 'image',
    label: 'Image principale',
    ok: Boolean(imageUrl),
    detail: imageUrl ? '' : 'Ajoutez une image principale (important pour le clic).',
    weight: 10,
  });
  checks.push({
    key: 'gallery',
    label: 'Plusieurs images (2+)',
    ok: galleryCount >= 2,
    detail: `Images détectées : ${galleryCount}`,
    weight: 4,
  });
  checks.push({
    key: 'content',
    label: 'Description suffisante (200+ mots)',
    ok: words >= 200,
    detail: `Mots : ${words}`,
    weight: 12,
  });
  checks.push({
    key: 'faq',
    label: 'FAQ (4+ questions)',
    ok: faqCount >= 4,
    detail: `FAQ : ${faqCount}`,
    weight: 10,
  });
  checks.push({
    key: 'compat',
    label: 'Compatibilité (3+ lignes)',
    ok: compatCount >= 3,
    detail: `Compatibilités : ${compatCount}`,
    weight: 8,
  });

  let score = 100;
  for (const c of checks) {
    if (!c.ok) score -= (Number.isFinite(c.weight) ? c.weight : 10);
  }
  if (score < 0) score = 0;
  if (score > 100) score = 100;

  return {
    mode,
    score,
    preview: {
      title: finalTitle,
      url,
      description: finalDescription,
    },
    computed: {
      baseUrl,
      urlPath,
      metaTitle: finalTitle,
      metaDescription: finalDescription,
    },
    checks,
  };
}

function parseLinesToArray(value) {
  if (typeof value !== 'string') return [];
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function getAdminUserIdFromRequest(req) {
  const value = req && req.session && req.session.admin && typeof req.session.admin.adminUserId === 'string'
    ? req.session.admin.adminUserId.trim()
    : '';
  return value && mongoose.Types.ObjectId.isValid(value)
    ? new mongoose.Types.ObjectId(value)
    : null;
}

function wantsJsonResponse(req) {
  const a = req && req.headers && typeof req.headers.accept === 'string' ? req.headers.accept : '';
  return a.includes('application/json');
}

function getSafeAdminReturnTo(value, fallback = '/admin/catalogue') {
  const raw = typeof value === 'string' ? value : '';
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!trimmed.startsWith('/admin')) return fallback;
  if (trimmed.startsWith('//')) return fallback;
  return trimmed;
}

function parseAdminSelectedIds(rawIds) {
  const ids = Array.isArray(rawIds)
    ? rawIds
    : typeof rawIds === 'string'
      ? [rawIds]
      : [];

  return Array.from(
    new Set(
      ids
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean)
    )
  );
}

function buildProductDraftPayloadFromProduct(product, { sourceNotes = '', profile = '' } = {}) {
  const compatibleReferences = Array.isArray(product && product.compatibleReferences)
    ? Array.from(
        new Set(
          product.compatibleReferences
            .map((value) => getTrimmedString(value))
            .filter(Boolean)
        )
      )
    : [];

  return {
    name: getTrimmedString(product && product.name),
    sku: getTrimmedString(product && product.sku),
    brand: getTrimmedString(product && product.brand),
    category: getTrimmedString(product && product.category),
    compatibleReferences,
    sourceNotes: getTrimmedString(sourceNotes),
    profile: getTrimmedString(profile),
  };
}

function hasProductDraftPayloadContent(payload) {
  return Boolean(
    getTrimmedString(payload && payload.name)
    || getTrimmedString(payload && payload.sku)
    || getTrimmedString(payload && payload.sourceNotes)
    || (Array.isArray(payload && payload.compatibleReferences) && payload.compatibleReferences.length)
  );
}

function buildProductDraftJobView(job, { includeDraft = false } = {}) {
  if (!job) return null;

  const hasDraft = job.hasDraft === true || Boolean(job.resultDraft);
  const requestedProfile = getTrimmedString(job && job.profile ? job.profile : (job.requestPayload && job.requestPayload.profile));
  const profileScope = requestedProfile.startsWith('batch_') ? 'batch' : 'single';
  const normalizedProfile = requestedProfile
    ? openaiProductGenerator.normalizeAiGenerationProfile(requestedProfile, { scope: profileScope })
    : '';
  const profileMeta = normalizedProfile
    ? openaiProductGenerator.getAiGenerationProfileMeta(normalizedProfile, { scope: profileScope })
    : null;

  return {
    jobId: String(job._id || job.jobId || ''),
    status: getTrimmedString(job.status),
    model: getTrimmedString(job.model),
    profile: profileMeta ? profileMeta.key : '',
    profileLabel: profileMeta ? profileMeta.label : '',
    errorMessage: getTrimmedString(job.errorMessage || job.error),
    createdAtLabel: job.createdAt ? formatDateTimeFR(job.createdAt) : '',
    completedAtLabel: job.completedAt ? formatDateTimeFR(job.completedAt) : '',
    hasDraft,
    draft: includeDraft && hasDraft ? buildGeneratedProductDraftResponse(job.resultDraft) : null,
  };
}

function scheduleProductDraftQueue() {
  if (productDraftQueueScheduled) return;
  productDraftQueueScheduled = true;

  setImmediate(() => {
    productDraftQueueScheduled = false;
    processProductDraftQueue().catch(() => {});
  });
}

async function claimProductDraftGenerationJob(jobId) {
  const startedAt = new Date();
  const filter = { status: 'queued' };
  if (jobId && mongoose.Types.ObjectId.isValid(jobId)) {
    filter._id = new mongoose.Types.ObjectId(jobId);
  }

  return ProductDraftGeneration.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'processing',
        startedAt,
        completedAt: null,
        errorMessage: '',
      },
    },
    {
      new: true,
      sort: { createdAt: 1 },
    }
  );
}

async function processProductDraftQueue() {
  while (activeProductDraftQueueWorkers < PRODUCT_DRAFT_QUEUE_CONCURRENCY) {
    const claimedJob = await claimProductDraftGenerationJob();
    if (!claimedJob) return;

    activeProductDraftQueueWorkers += 1;

    runProductDraftGenerationJob(claimedJob)
      .catch(() => {})
      .finally(() => {
        activeProductDraftQueueWorkers = Math.max(0, activeProductDraftQueueWorkers - 1);
        scheduleProductDraftQueue();
      });
  }
}

async function runProductDraftGenerationJob(jobOrId) {
  const job = jobOrId && typeof jobOrId === 'object' && jobOrId.requestPayload
    ? jobOrId
    : await claimProductDraftGenerationJob(typeof jobOrId === 'string' ? jobOrId : '');

  if (!job) return;

  const jobId = String(job._id);
  const abortController = new AbortController();
  activeProductDraftAbortControllers.set(jobId, abortController);

  try {
    const requestedProfile = getTrimmedString(job && job.requestPayload && job.requestPayload.profile);
    const profileScope = requestedProfile.startsWith('batch_') ? 'batch' : 'single';
    const normalizedProfile = openaiProductGenerator.normalizeAiGenerationProfile(requestedProfile, { scope: profileScope });
    const generated = await openaiProductGenerator.generateProductSheet(job.requestPayload || {}, {
      profile: normalizedProfile,
      scope: profileScope,
      abortSignal: abortController.signal,
    });
    await ProductDraftGeneration.updateOne(
      { _id: job._id, status: 'processing' },
      {
        $set: {
          status: 'completed',
          model: generated && generated.model ? String(generated.model) : '',
          resultDraft: generated && generated.draft ? generated.draft : null,
          errorMessage: '',
          completedAt: new Date(),
        },
      }
    );
  } catch (err) {
    const isCanceled = err && err.code === 'OPENAI_ABORTED';
    await ProductDraftGeneration.updateOne(
      { _id: job._id, status: 'processing' },
      {
        $set: {
          status: isCanceled ? 'canceled' : 'failed',
          errorMessage: isCanceled
            ? 'Génération IA arrêtée à la demande.'
            : (err && err.message ? String(err.message) : 'Erreur pendant la génération IA.'),
          completedAt: new Date(),
        },
      }
    );
  } finally {
    activeProductDraftAbortControllers.delete(jobId);
  }
}

async function postAdminGenerateProductDraft(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      return res.status(503).json({
        ok: false,
        error: 'La base de données n’est pas disponible. Réessayez dans quelques instants.',
      });
    }

    const rate = consumeRateLimit(ADMIN_AI_PRODUCT_BUCKETS, getClientIp(req), {
      limit: ADMIN_AI_PRODUCT_LIMIT,
      windowMs: ADMIN_AI_PRODUCT_WINDOW_MS,
      units: 1,
    });

    if (rate.limited) {
      return res.status(429).json({
        ok: false,
        error: 'Trop de demandes IA en peu de temps. Merci de patienter quelques minutes puis de réessayer.',
      });
    }

    const aiProfile = openaiProductGenerator.normalizeAiGenerationProfile(req.body && req.body.aiProfile, { scope: 'single' });
    const aiProfileMeta = openaiProductGenerator.getAiGenerationProfileMeta(aiProfile, { scope: 'single' });

    const payload = {
      name: getTrimmedString(req.body && req.body.name),
      sku: getTrimmedString(req.body && req.body.sku),
      brand: getTrimmedString(req.body && req.body.brand),
      category: getTrimmedString(req.body && req.body.category),
      compatibleReferences: parseLinesToArray(getTrimmedString(req.body && req.body.compatibleReferences)),
      sourceNotes: getTrimmedString(req.body && req.body.sourceNotes),
      profile: aiProfile,
    };
    const productId = req.body && typeof req.body.productId === 'string' && mongoose.Types.ObjectId.isValid(req.body.productId)
      ? new mongoose.Types.ObjectId(req.body.productId)
      : null;
    const adminUserId = getAdminUserIdFromRequest(req);

    if (!payload.name && !payload.sku && !payload.compatibleReferences.length && !payload.sourceNotes) {
      return res.status(400).json({
        ok: false,
        error: 'Renseignez au moins un nom de produit, une référence ou quelques notes avant de lancer l’IA.',
      });
    }

    if (productId) {
      const activeFilter = {
        productId,
        status: { $in: ['queued', 'processing'] },
        adminUserId: adminUserId || null,
      };
      const existingActiveJob = await ProductDraftGeneration.findOne(activeFilter)
        .sort({ createdAt: -1 })
        .lean();

      if (existingActiveJob) {
        const existingProfile = openaiProductGenerator.normalizeAiGenerationProfile(
          existingActiveJob && existingActiveJob.requestPayload ? existingActiveJob.requestPayload.profile : '',
          { scope: 'single' }
        );

        if (existingProfile && existingProfile !== aiProfile) {
          const existingProfileMeta = openaiProductGenerator.getAiGenerationProfileMeta(existingProfile, { scope: 'single' });
          return res.status(409).json({
            ok: false,
            error: `Une génération IA est déjà en cours pour cette fiche en mode ${existingProfileMeta.label}. Merci d’attendre sa fin avant d’en lancer une autre avec un mode différent.`,
          });
        }

        return res.status(202).json({
          ok: true,
          jobId: String(existingActiveJob._id),
          status: existingActiveJob.status,
          profile: existingProfile || aiProfile,
        });
      }
    }

    const job = await ProductDraftGeneration.create({
      productId,
      adminUserId,
      status: 'queued',
      requestPayload: payload,
    });

    scheduleProductDraftQueue();

    return res.status(202).json({
      ok: true,
      jobId: String(job._id),
      status: 'queued',
      profile: aiProfile,
      profileLabel: aiProfileMeta.label,
    });
  } catch (err) {
    if (err && err.code === 'OPENAI_API_KEY_MISSING') {
      return res.status(400).json({
        ok: false,
        error: 'La clé OPENAI_API_KEY est absente dans l’environnement du projet.',
      });
    }

    if (err && (err.code === 'OPENAI_API_ERROR' || err.code === 'OPENAI_INVALID_RESPONSE')) {
      return res.status(502).json({
        ok: false,
        error: err.message || 'Erreur lors de la génération IA.',
      });
    }

    if (err && err.code === 'OPENAI_NETWORK_ERROR') {
      return res.status(502).json({
        ok: false,
        error: err.message || 'Impossible de contacter OpenAI depuis le serveur.',
      });
    }

    return next(err);
  }
}

function parseObjectIdListFromLines(value) {
  const lines = parseLinesToArray(value);
  const ids = [];
  for (const line of lines) {
    if (mongoose.Types.ObjectId.isValid(line)) {
      ids.push(new mongoose.Types.ObjectId(line));
    }
  }
  return ids;
}

function parsePairsFromLines(value) {
  const lines = parseLinesToArray(value);
  const pairs = [];

  for (const line of lines) {
    const sepIndex =
      line.indexOf(':') >= 0
        ? line.indexOf(':')
        : line.indexOf('=') >= 0
          ? line.indexOf('=')
          : line.indexOf('|');

    if (sepIndex <= 0) continue;

    const label = line.slice(0, sepIndex).trim();
    const rawValue = line.slice(sepIndex + 1).trim();
    if (!label || !rawValue) continue;

    pairs.push({ label, value: rawValue });
  }

  return pairs;
}

function upsertSpecPair(specs, key, displayLabel, value) {
  if (!Array.isArray(specs)) return;

  const target = String(key || '').trim().toLowerCase();
  if (!target) return;

  const v = typeof value === 'string' ? value.trim() : '';
  const idx = specs.findIndex((p) => p && p.label && String(p.label).trim().toLowerCase() === target);

  if (!v) {
    if (idx >= 0) specs.splice(idx, 1);
    return;
  }

  if (idx >= 0) specs[idx].value = v;
  else specs.push({ label: displayLabel, value: v });
}

function parseStepsFromLines(value) {
  const lines = parseLinesToArray(value);
  const steps = [];

  for (const line of lines) {
    const sepIndex = line.indexOf(':') >= 0 ? line.indexOf(':') : line.indexOf('|');
    if (sepIndex <= 0) continue;

    const title = line.slice(0, sepIndex).trim();
    const description = line.slice(sepIndex + 1).trim();
    if (!title || !description) continue;

    steps.push({ title, description });
  }

  return steps;
}

function splitParts(line) {
  if (line.includes('\t')) return line.split('\t').map((p) => p.trim()); // collage Excel
  if (line.includes('|')) return line.split('|').map((p) => p.trim());
  if (line.includes(';')) return line.split(';').map((p) => p.trim());
  return line.split(',').map((p) => p.trim());
}

function parseCompatibilityFromLines(value) {
  const lines = parseLinesToArray(value);
  const items = [];

  for (const line of lines) {
    const parts = splitParts(line);
    const make = (parts[0] || '').trim();
    const model = (parts[1] || '').trim();
    const years = (parts[2] || '').trim();
    const engine = (parts[3] || '').trim();
    const kw = parseInt(String(parts[4] || '').replace(/[^0-9]/g, ''), 10) || 0;
    const ch = parseInt(String(parts[5] || '').replace(/[^0-9]/g, ''), 10) || 0;

    if (!make && !model && !years && !engine) continue;

    items.push({ make, model, years, engine, kw, ch });
  }

  return items;
}

function parseFaqsFromLines(value) {
  const lines = parseLinesToArray(value);
  const items = [];

  for (const line of lines) {
    const sepIndex = line.indexOf('|') >= 0 ? line.indexOf('|') : line.indexOf(':');
    if (sepIndex <= 0) continue;

    const question = line.slice(0, sepIndex).trim();
    const answer = line.slice(sepIndex + 1).trim();
    if (!question || !answer) continue;

    items.push({ question, answer });
  }

  return items;
}

async function getCompatibilityIndex() {
  const byMake = new Map();

  const makeDocs = await VehicleMake.find({})
    .select('_id name models')
    .sort({ nameLower: 1 })
    .limit(2000)
    .lean();

  for (const m of makeDocs) {
    const make = m && m.name ? String(m.name).trim() : '';
    if (!make) continue;
    if (!byMake.has(make)) byMake.set(make, new Set());
    const models = m && Array.isArray(m.models) ? m.models : [];
    for (const mod of models) {
      const model = mod && mod.name ? String(mod.name).trim() : '';
      if (model) byMake.get(make).add(model);
    }
  }

  const docs = await Product.find({ compatibility: { $exists: true, $ne: [] } })
    .select('compatibility.make compatibility.model')
    .limit(2000)
    .lean();

  for (const d of docs) {
    const list = d && Array.isArray(d.compatibility) ? d.compatibility : [];
    for (const it of list) {
      const make = it && it.make ? String(it.make).trim() : '';
      const model = it && it.model ? String(it.model).trim() : '';
      if (!make) continue;
      if (!byMake.has(make)) byMake.set(make, new Set());
      if (model) byMake.get(make).add(model);
    }
  }

  const makes = Array.from(byMake.keys()).sort((a, b) => String(a).localeCompare(String(b), 'fr'));
  const modelsByMake = {};
  for (const make of makes) {
    const models = byMake.get(make) ? Array.from(byMake.get(make)) : [];
    modelsByMake[make] = models.sort((a, b) => String(a).localeCompare(String(b), 'fr'));
  }

  return { makes, modelsByMake };
}

function normalizeVehicleName(value) {
  const name = getTrimmedString(value);
  return {
    name,
    nameLower: name ? name.trim().toLowerCase() : '',
  };
}

function cleanupVehicleModelName(value) {
  let s = typeof value === 'string' ? value : '';
  s = s.trim();
  if (!s) return '';

  s = s.replace(/\(\s*((?:19|20)\d{2})(?:\s*[-–\/\s]+\s*((?:19|20)\d{2}))?\s*\)\s*$/g, '').trim();
  s = s.replace(/(?:^|\s)((?:19|20)\d{2})(?:\s*[-–\/\s]+\s*((?:19|20)\d{2}))?\s*$/g, '').trim();
  s = s.replace(/\s{2,}/g, ' ').trim();
  s = s.replace(/[-–\/\s]+$/g, '').trim();

  return s;
}

function getAdminVehiclesReturnTo(req) {
  const raw = req && req.body && typeof req.body.returnTo === 'string' ? req.body.returnTo : '';
  const value = raw.trim();
  if (value && value.startsWith('/admin/vehicules')) return value;
  return '/admin/vehicules';
}

async function seedVehicleMakesIfEmpty() {
  const existingCount = await VehicleMake.countDocuments({});
  if (existingCount > 0) return;

  const defaults = [
    'Audi',
    'BMW',
    'Citroën',
    'Dacia',
    'Fiat',
    'Ford',
    'Hyundai',
    'Kia',
    'Mercedes',
    'Nissan',
    'Opel',
    'Peugeot',
    'Renault',
    'Seat',
    'Skoda',
    'Toyota',
    'Volkswagen',
    'Volvo',
  ];

  await VehicleMake.insertMany(
    defaults.map((name) => {
      const n = normalizeVehicleName(name);
      return { name: n.name, nameLower: n.nameLower, models: [] };
    })
  );
}

async function getAdminVehicleMakesPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    if (!dbConnected) {
      return res.status(503).render('admin/vehicle-makes', {
        title: 'Admin - Marques & modèles',
        dbConnected,
        errorMessage: "La base de données n'est pas disponible.",
        selectedMakeId: '',
        makes: [],
      });
    }

    const errorMessage = req.session.adminVehicleMakeError || null;
    delete req.session.adminVehicleMakeError;

    await seedVehicleMakesIfEmpty();

    const makes = await VehicleMake.find({})
      .sort({ nameLower: 1 })
      .limit(2000)
      .lean();

    const requestedMakeId =
      req && req.query && typeof req.query.makeId === 'string' ? req.query.makeId.trim() : '';

    const mappedMakes = makes.map((m) => ({
      id: String(m._id),
      name: m.name || '',
      models: Array.isArray(m.models)
        ? m.models.filter((x) => x && x.name).map((x) => ({ id: String(x._id), name: x.name }))
        : [],
    }));

    const selectedMakeId =
      requestedMakeId &&
      mongoose.Types.ObjectId.isValid(requestedMakeId) &&
      mappedMakes.some((m) => m && m.id === requestedMakeId)
        ? requestedMakeId
        : mappedMakes[0]
          ? mappedMakes[0].id
          : '';

    return res.render('admin/vehicle-makes', {
      title: 'Admin - Marques & modèles',
      dbConnected,
      errorMessage,
      selectedMakeId,
      makes: mappedMakes,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCreateVehicleMake(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/vehicules');

    const normalized = normalizeVehicleName(req.body.name);
    if (!normalized.name) {
      req.session.adminVehicleMakeError = 'Merci de renseigner un nom de marque.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }

    await VehicleMake.create({
      name: normalized.name,
      nameLower: normalized.nameLower,
      models: [],
    });

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Marque créée.' });
    return res.redirect(getAdminVehiclesReturnTo(req));
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminVehicleMakeError = 'Cette marque existe déjà.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }
    return next(err);
  }
}

async function postAdminUpdateVehicleMake(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/vehicules');

    const { makeId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(makeId)) return res.redirect('/admin/vehicules');

    const normalized = normalizeVehicleName(req.body.name);
    if (!normalized.name) {
      req.session.adminVehicleMakeError = 'Nom de marque invalide.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }

    await VehicleMake.findByIdAndUpdate(makeId, {
      $set: { name: normalized.name, nameLower: normalized.nameLower },
    });

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Marque mise à jour.' });
    return res.redirect(getAdminVehiclesReturnTo(req));
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminVehicleMakeError = 'Cette marque existe déjà.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }
    return next(err);
  }
}

async function postAdminDeleteVehicleMake(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/vehicules');

    const { makeId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(makeId)) return res.redirect('/admin/vehicules');

    await VehicleMake.findByIdAndDelete(makeId);
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Marque supprimée.', data: { deletedIds: [makeId] } });
    return res.redirect(getAdminVehiclesReturnTo(req));
  } catch (err) {
    return next(err);
  }
}

async function postAdminAddVehicleModel(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/vehicules');

    const { makeId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(makeId)) return res.redirect('/admin/vehicules');

    const normalized = normalizeVehicleName(cleanupVehicleModelName(req.body.modelName));
    if (!normalized.name) {
      req.session.adminVehicleMakeError = 'Merci de renseigner un nom de modèle.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }

    const make = await VehicleMake.findById(makeId);
    if (!make) return res.redirect('/admin/vehicules');

    const exists = Array.isArray(make.models)
      ? make.models.some((m) => m && m.nameLower === normalized.nameLower)
      : false;
    if (exists) {
      req.session.adminVehicleMakeError = 'Ce modèle existe déjà pour cette marque.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }

    make.models.push({ name: normalized.name, nameLower: normalized.nameLower });
    await make.save();
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Modèle ajouté.' });
    return res.redirect(getAdminVehiclesReturnTo(req));
  } catch (err) {
    return next(err);
  }
}

async function postAdminUpdateVehicleModel(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/vehicules');

    const { makeId, modelId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(makeId)) return res.redirect('/admin/vehicules');
    if (!mongoose.Types.ObjectId.isValid(modelId)) return res.redirect(getAdminVehiclesReturnTo(req));

    const normalized = normalizeVehicleName(cleanupVehicleModelName(req.body.modelName));
    if (!normalized.name) {
      req.session.adminVehicleMakeError = 'Nom de modèle invalide.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }

    const make = await VehicleMake.findById(makeId);
    if (!make) return res.redirect('/admin/vehicules');

    const models = Array.isArray(make.models) ? make.models : [];
    const idx = models.findIndex((m) => m && String(m._id) === String(modelId));
    if (idx < 0) return res.redirect(getAdminVehiclesReturnTo(req));

    const exists = models.some(
      (m, i) => i !== idx && m && m.nameLower === normalized.nameLower
    );
    if (exists) {
      req.session.adminVehicleMakeError = 'Ce modèle existe déjà pour cette marque.';
      return res.redirect(getAdminVehiclesReturnTo(req));
    }

    make.models[idx].name = normalized.name;
    make.models[idx].nameLower = normalized.nameLower;
    await make.save();

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Modèle mis à jour.' });
    return res.redirect(getAdminVehiclesReturnTo(req));
  } catch (err) {
    return next(err);
  }
}

async function postAdminDeleteVehicleModel(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/vehicules');

    const { makeId, modelId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(makeId)) return res.redirect('/admin/vehicules');
    if (!mongoose.Types.ObjectId.isValid(modelId)) return res.redirect(getAdminVehiclesReturnTo(req));

    const make = await VehicleMake.findById(makeId);
    if (!make) return res.redirect('/admin/vehicules');

    const before = Array.isArray(make.models) ? make.models.length : 0;
    make.models = Array.isArray(make.models)
      ? make.models.filter((m) => m && String(m._id) !== String(modelId))
      : [];

    if ((Array.isArray(make.models) ? make.models.length : 0) !== before) {
      await make.save();
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Modèle supprimé.', data: { deletedIds: [modelId] } });
    return res.redirect(getAdminVehiclesReturnTo(req));
  } catch (err) {
    return next(err);
  }
}

async function getAdminCatalogPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    scheduleProductDraftQueue();

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const cat = typeof req.query.cat === 'string' ? req.query.cat.trim() : '';
    const stock = typeof req.query.stock === 'string' ? req.query.stock.trim() : '';
    const sortRaw = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
    const allowedSortKeys = new Set(['updated_desc', 'updated_asc', 'category_asc', 'category_desc', 'seo_desc', 'seo_asc', 'name_asc', 'name_desc', 'price_asc', 'price_desc', 'stock_asc', 'stock_desc']);
    const sortKey = allowedSortKeys.has(sortRaw) ? sortRaw : 'updated_desc';
    const requiresMemorySort = sortKey === 'seo_desc' || sortKey === 'seo_asc';

    const pageRaw = typeof req.query.page === 'string' ? req.query.page.trim() : '';
    const requestedPage = Math.max(1, Number.parseInt(pageRaw || '1', 10) || 1);
    const limitRaw = typeof req.query.limit === 'string' ? req.query.limit.trim() : '';
    const requestedLimit = Math.max(1, Number.parseInt(limitRaw || '20', 10) || 20);
    const allowedLimits = new Set([20, 50, 100, 200]);
    const perPage = allowedLimits.has(requestedLimit) ? requestedLimit : 20;

    if (!dbConnected) {
      return res.render('admin/catalog', {
        title: 'Admin - Catalogue',
        dbConnected,
        products: [],
        categoryOptions: [],
        filters: { q, cat, stock, sort: sortKey },
        successMessage: null,
        errorMessage: "La base de données n'est pas disponible.",
        activeAiDraftJobsCount: 0,
        pagination: {
          page: 1,
          perPage,
          totalItems: 0,
          totalPages: 1,
          from: 0,
          to: 0,
          hasPrev: false,
          hasNext: false,
          prevPage: 1,
          nextPage: 1,
        },
        ...buildAiProfileViewData(),
      });
    }

    const successMessage = req.session.adminCatalogSuccess || null;
    const errorMessage = req.session.adminCatalogError || null;
    delete req.session.adminCatalogSuccess;
    delete req.session.adminCatalogError;

    const categoryDocs = await Category.find({})
      .sort({ sortOrder: 1, name: 1 })
      .select('_id name')
      .lean();

    const categoryOptions = (categoryDocs || []).map((c) => {
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      return { value: name, label: name };
    }).filter((c) => c.value);

    const productQuery = {};

    Object.assign(productQuery, buildStockQuery(stock));

    if (cat) {
      if (cat.includes('>')) {
        productQuery.category = cat;
      } else {
        const rx = new RegExp(`^${escapeRegExp(cat)}(\\s*>|$)`);
        productQuery.category = { $regex: rx };
      }
    }

    if (q) {
      const rx = new RegExp(escapeRegExp(q), 'i');
      productQuery.$or = [
        { name: rx },
        { sku: rx },
        { brand: rx },
        { category: rx },
        { slug: rx },
        { 'seo.metaTitle': rx },
        { 'seo.metaDescription': rx },
        { 'compatibility.make': rx },
        { 'compatibility.model': rx },
        { 'compatibility.years': rx },
        { 'compatibility.engine': rx },
        { 'faqs.question': rx },
        { 'faqs.answer': rx },
      ];
    }

    const totalItems = await Product.countDocuments(productQuery);
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const page = Math.min(requestedPage, totalPages);
    const skip = (page - 1) * perPage;
    const adminUserId = getAdminUserIdFromRequest(req);
    const activeAiDraftJobsCount = await ProductDraftGeneration.countDocuments({
      adminUserId: adminUserId || null,
      status: { $in: ['queued', 'processing'] },
    });

    const seoScoresByProductId = new Map();
    let products;

    if (requiresMemorySort) {
      const rawProducts = await Product.find(productQuery)
        .sort({ updatedAt: -1 })
        .lean();

      rawProducts.forEach((product) => {
        const score = computeCatalogSeoScore(product);
        seoScoresByProductId.set(String(product._id), score);
      });

      rawProducts.sort((a, b) => {
        const scoreA = seoScoresByProductId.get(String(a._id)) || 0;
        const scoreB = seoScoresByProductId.get(String(b._id)) || 0;
        if (scoreA !== scoreB) {
          return sortKey === 'seo_desc' ? scoreB - scoreA : scoreA - scoreB;
        }
        const dateA = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
        const dateB = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
        return dateB - dateA;
      });

      products = rawProducts.slice(skip, skip + perPage);
    } else {
      const mongoSort = resolveAdminCatalogMongoSort(sortKey);
      products = await Product.find(productQuery)
        .sort(mongoSort)
        .skip(skip)
        .limit(perPage)
        .lean();
    }

    const productObjectIds = products
      .map((p) => (p && p._id ? p._id : null))
      .filter(Boolean);
    const latestJobsByProductId = new Map();

    if (productObjectIds.length) {
      const latestJobs = await ProductDraftGeneration.aggregate([
        {
          $match: {
            productId: { $in: productObjectIds },
            adminUserId: adminUserId || null,
          },
        },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: '$productId',
            jobId: { $first: '$_id' },
            status: { $first: '$status' },
            model: { $first: '$model' },
            profile: { $first: '$requestPayload.profile' },
            errorMessage: { $first: '$errorMessage' },
            createdAt: { $first: '$createdAt' },
            completedAt: { $first: '$completedAt' },
            hasDraft: {
              $first: {
                $cond: [
                  { $ifNull: ['$resultDraft', false] },
                  true,
                  false
                ]
              }
            },
          },
        },
      ]);

      for (const job of latestJobs) {
        latestJobsByProductId.set(String(job._id), buildProductDraftJobView(job));
      }
    }

    const viewProducts = products.map((p) => ({
      seoScore: seoScoresByProductId.has(String(p._id))
        ? seoScoresByProductId.get(String(p._id))
        : computeCatalogSeoScore(p),
      id: String(p._id),
      name: p.name,
      sku: p.sku,
      category: p.category,
      brand: p.brand,
      price: formatEuro(p.priceCents),
      inStock: p.inStock,
      stockQty: Number.isFinite(p.stockQty) ? p.stockQty : null,
      isPublished: p.isPublished !== false,
      vatRecoverable: p.vatRecoverable === true,
      aiDraft: latestJobsByProductId.get(String(p._id)) || null,
    }));

    return res.render('admin/catalog', {
      title: 'Admin - Catalogue',
      dbConnected,
      products: viewProducts,
      categoryOptions,
      filters: { q, cat, stock, sort: sortKey },
      successMessage,
      errorMessage,
      activeAiDraftJobsCount,
      pagination: {
        page,
        perPage,
        totalItems,
        totalPages,
        from: totalItems ? skip + 1 : 0,
        to: totalItems ? Math.min(skip + perPage, totalItems) : 0,
        hasPrev: page > 1,
        hasNext: page < totalPages,
        prevPage: Math.max(1, page - 1),
        nextPage: Math.min(totalPages, page + 1),
      },
      ...buildAiProfileViewData(),
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminBulkDeleteProducts(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    const uniqueIds = parseAdminSelectedIds(req.body && (req.body.productIds || req.body.productId || req.body.ids));
    const safeReturnTo = getSafeAdminReturnTo(req.body && req.body.returnTo, '/admin/catalogue');

    if (!uniqueIds.length) {
      req.session.adminCatalogError = 'Aucun produit sélectionné.';
      return res.redirect(safeReturnTo);
    }

    const validIds = uniqueIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!validIds.length) {
      req.session.adminCatalogError = 'Sélection invalide.';
      return res.redirect(safeReturnTo);
    }

    const selected = await Product.find({ _id: { $in: validIds } })
      .select('_id imageUrl galleryUrls')
      .lean();

    if (!selected.length) {
      req.session.adminCatalogError = 'Aucun produit trouvé.';
      return res.redirect(safeReturnTo);
    }

    const selectedObjectIds = selected
      .map((p) => (p && p._id ? p._id : null))
      .filter(Boolean);

    const usedItemIds = await Order.distinct('items.productId', {
      'items.productId': { $in: selectedObjectIds },
    });
    const usedConsigneIds = await Order.distinct('consigne.lines.productId', {
      'consigne.lines.productId': { $in: selectedObjectIds },
    });
    const usedSet = new Set(
      ([]
        .concat(Array.isArray(usedItemIds) ? usedItemIds : [])
        .concat(Array.isArray(usedConsigneIds) ? usedConsigneIds : []))
        .map((id) => String(id))
    );

    const deletable = selected.filter((p) => p && p._id && !usedSet.has(String(p._id)));
    const blockedCount = selected.length - deletable.length;

    if (!deletable.length) {
      if (wantsJsonResponse(req)) return res.status(409).json({ ok: false, error: 'Impossible de supprimer : les produits sélectionnés sont présents dans une ou plusieurs commandes.' });
      req.session.adminCatalogError =
        'Impossible de supprimer : les produits sélectionnés sont présents dans une ou plusieurs commandes.';
      return res.redirect(safeReturnTo);
    }

    const selectedIds = deletable.map((p) => p && p._id).filter(Boolean);
    // D'abord la base, PUIS les photos (voir suppression d'une seule fiche).
    const result = await Product.deleteMany({ _id: { $in: selectedIds } });
    try {
      await effacerPhotosSansAutreFiche(
        deletable.flatMap((p) => [p.imageUrl, ...(Array.isArray(p.galleryUrls) ? p.galleryUrls : [])]),
        deletable.map((p) => p._id)
      );
    } catch (errPhotos) {
      console.error('[catalogue] Nettoyage des photos impossible :', errPhotos && errPhotos.message ? errPhotos.message : errPhotos);
    }
    const deletedCount = Number.isFinite(result && result.deletedCount) ? result.deletedCount : 0;

    if (!deletedCount) {
      req.session.adminCatalogError = 'Aucun produit supprimé.';
      return res.redirect(safeReturnTo);
    }

    req.session.adminCatalogSuccess = blockedCount
      ? `${deletedCount} produit(s) supprimé(s). ${blockedCount} ignoré(s) (présents dans des commandes).`
      : `${deletedCount} produit(s) supprimé(s).`;

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: deletedCount + ' produit(s) supprimé(s).', data: { deletedIds: selectedIds.map(String), deletedCount, blockedCount } });
    return res.redirect(safeReturnTo);
  } catch (err) {
    return next(err);
  }
}

/* Lit les 4 prix de zone (Corse / DOM-TOM / Europe / International) depuis le
 * formulaire. Vide ou invalide → null = retombe sur le prix métropole. La
 * métropole reste portée par domicilePriceCents (zonePricesCents.metropole = null). */
function parseShippingZonePrices(body) {
  const one = (raw) => {
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (!v) return null;
    const c = parsePriceToCents(v);
    return (typeof c === 'number' && c >= 0) ? c : null;
  };
  return {
    metropole: null,
    corse: one(body && body.zoneCorse),
    domtom: one(body && body.zoneDomtom),
    europe: one(body && body.zoneEurope),
    /* Vide → prix Europe (Grande-Bretagne seule ; l'Irlande du Nord reste Europe). */
    royaumeuni: one(body && body.zoneRoyaumeUni),
    international: one(body && body.zoneInternational),
  };
}

function formatShippingZoneInputs(zonePricesCents) {
  const z = zonePricesCents || {};
  const fmt = (v) => (typeof v === 'number' && Number.isFinite(v)) ? formatPriceForInput(v) : '';
  return { corse: fmt(z.corse), domtom: fmt(z.domtom), europe: fmt(z.europe), royaumeuni: fmt(z.royaumeuni), international: fmt(z.international) };
}

async function getAdminShippingClassesPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    const errorMessage = req.session.adminShippingClassError || null;
    const form = req.session.adminShippingClassForm || {
      name: '',
      sortOrder: '',
      domicilePrice: '',
      isActive: true,
      isDefault: false,
    };
    delete req.session.adminShippingClassError;
    delete req.session.adminShippingClassForm;

    if (!dbConnected) {
      return res.render('admin/shipping-classes', {
        title: 'Admin - Expédition',
        dbConnected,
        errorMessage: "La base de données n'est pas disponible.",
        form,
        shippingClasses: [],
      });
    }

    const classes = await ShippingClass.find({})
      .sort({ sortOrder: 1, name: 1 })
      .lean();

    const usedCounts = await Product.aggregate([
      { $match: { shippingClassId: { $ne: null } } },
      { $group: { _id: '$shippingClassId', count: { $sum: 1 } } },
    ]);

    const usedById = new Map();
    for (const row of usedCounts) {
      if (!row || !row._id) continue;
      usedById.set(String(row._id), Number.isFinite(row.count) ? row.count : 0);
    }

    const shippingClasses = classes.map((c) => {
      const id = String(c._id);
      const usedCount = usedById.get(id) || 0;
      const isDefault = c.isDefault === true;
      const canDelete = usedCount === 0 && !isDefault;
      return {
        id,
        name: c.name || '',
        slug: c.slug || '',
        sortOrder: Number.isFinite(c.sortOrder) ? c.sortOrder : 0,
        isActive: c.isActive !== false,
        isDefault,
        domicilePrice: formatEuro(c.domicilePriceCents),
        domicilePriceInput: formatPriceForInput(c.domicilePriceCents),
        zonePriceInputs: formatShippingZoneInputs(c.zonePricesCents),
        usedCount,
        canDelete,
      };
    });

    return res.render('admin/shipping-classes', {
      title: 'Admin - Expédition',
      dbConnected,
      errorMessage,
      form,
      shippingClasses,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCreateShippingClass(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/expedition');

    const name = getTrimmedString(req.body.name);
    const sortOrderRaw = typeof req.body.sortOrder === 'string' ? req.body.sortOrder.trim() : '';
    const sortOrderNum = sortOrderRaw ? Number(sortOrderRaw) : 0;
    const sortOrder = Number.isFinite(sortOrderNum) ? Math.floor(sortOrderNum) : 0;
    const domicilePriceRaw = getTrimmedString(req.body.domicilePrice);
    const domicilePriceCents = domicilePriceRaw ? parsePriceToCents(domicilePriceRaw) : 0;
    const isActive = req.body.isActive === 'on' || req.body.isActive === 'true';
    const isDefault = req.body.isDefault === 'on' || req.body.isDefault === 'true';

    req.session.adminShippingClassForm = {
      name,
      sortOrder: sortOrderRaw,
      domicilePrice: domicilePriceRaw,
      isActive,
      isDefault,
    };

    if (!name) {
      req.session.adminShippingClassError = 'Merci de renseigner un nom.';
      return res.redirect('/admin/expedition');
    }

    const slug = slugify(name);
    if (!slug) {
      req.session.adminShippingClassError = 'Nom invalide.';
      return res.redirect('/admin/expedition');
    }

    if (domicilePriceCents === null) {
      req.session.adminShippingClassError = 'Prix domicile invalide.';
      return res.redirect('/admin/expedition');
    }

    const created = await ShippingClass.create({
      name,
      slug,
      sortOrder,
      isActive,
      isDefault,
      domicilePriceCents,
      zonePricesCents: parseShippingZonePrices(req.body),
    });

    delete req.session.adminShippingClassForm;
    delete req.session.adminShippingClassError;

    if (isDefault) {
      await ShippingClass.updateMany(
        { _id: { $ne: created._id } },
        { $set: { isDefault: false } }
      );
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Classe d\'expédition créée.' });
    return res.redirect('/admin/expedition');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminShippingClassError = 'Cette classe existe déjà (slug en double).';
      return res.redirect('/admin/expedition');
    }
    return next(err);
  }
}

async function postAdminUpdateShippingClass(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { classId } = req.params;
    if (!dbConnected) return res.redirect('/admin/expedition');
    if (!mongoose.Types.ObjectId.isValid(classId)) return res.redirect('/admin/expedition');

    const existing = await ShippingClass.findById(classId).lean();
    if (!existing) return res.redirect('/admin/expedition');

    const name = getTrimmedString(req.body.name);
    const sortOrderRaw = typeof req.body.sortOrder === 'string' ? req.body.sortOrder.trim() : '';
    const sortOrderNum = sortOrderRaw ? Number(sortOrderRaw) : 0;
    const sortOrder = Number.isFinite(sortOrderNum) ? Math.floor(sortOrderNum) : 0;
    const domicilePriceRaw = getTrimmedString(req.body.domicilePrice);
    const domicilePriceCents = domicilePriceRaw ? parsePriceToCents(domicilePriceRaw) : 0;
    const isActive = req.body.isActive === 'on' || req.body.isActive === 'true';
    const wantsDefault = req.body.isDefault === 'on' || req.body.isDefault === 'true';

    if (!name) {
      req.session.adminShippingClassError = 'Nom invalide.';
      return res.redirect('/admin/expedition');
    }

    const slug = slugify(name);
    if (!slug) {
      req.session.adminShippingClassError = 'Nom invalide.';
      return res.redirect('/admin/expedition');
    }

    if (domicilePriceCents === null) {
      req.session.adminShippingClassError = 'Prix domicile invalide.';
      return res.redirect('/admin/expedition');
    }

    const isDefault = existing.isDefault === true ? true : wantsDefault;

    await ShippingClass.findByIdAndUpdate(classId, {
      $set: {
        name,
        slug,
        sortOrder,
        isActive,
        isDefault,
        domicilePriceCents,
        zonePricesCents: parseShippingZonePrices(req.body),
      },
    });

    if (isDefault) {
      await ShippingClass.updateMany(
        { _id: { $ne: new mongoose.Types.ObjectId(classId) } },
        { $set: { isDefault: false } }
      );
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Classe d\'expédition mise à jour.' });
    return res.redirect('/admin/expedition');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminShippingClassError = 'Cette classe existe déjà (slug en double).';
      return res.redirect('/admin/expedition');
    }
    return next(err);
  }
}

async function postAdminDeleteShippingClass(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { classId } = req.params;
    if (!dbConnected) return res.redirect('/admin/expedition');
    if (!mongoose.Types.ObjectId.isValid(classId)) return res.redirect('/admin/expedition');

    const existing = await ShippingClass.findById(classId).lean();
    if (!existing) return res.redirect('/admin/expedition');
    if (existing.isDefault === true) {
      if (wantsJsonResponse(req)) return res.status(409).json({ ok: false, error: 'Impossible de supprimer : classe par défaut.' });
      req.session.adminShippingClassError = 'Impossible de supprimer : classe par défaut.';
      return res.redirect('/admin/expedition');
    }

    const objId = new mongoose.Types.ObjectId(classId);
    const usedCount = await Product.countDocuments({ shippingClassId: objId });

    // Cible de réaffectation : un id de classe valide, ou null (= « aucune »,
    // les produits/catégories retomberont sur la classe par défaut au checkout).
    const rawTarget = (req.body && typeof req.body.reassignToId === 'string')
      ? req.body.reassignToId.trim()
      : '';

    const failReassign = (status, msg) => {
      if (wantsJsonResponse(req)) return res.status(status).json({ ok: false, error: msg });
      req.session.adminShippingClassError = msg;
      return res.redirect('/admin/expedition');
    };

    let newClassId = null; // null = aucune classe (utilisera la classe par défaut)

    if (usedCount > 0) {
      // Réaffectation obligatoire : il faut indiquer quoi faire des produits.
      if (!rawTarget) {
        return failReassign(409, 'Impossible de supprimer : classe utilisée par des produits. Choisissez une classe de réaffectation.');
      }
      if (rawTarget !== 'none') {
        if (!mongoose.Types.ObjectId.isValid(rawTarget) || rawTarget === String(classId)) {
          return failReassign(400, 'Réaffectation invalide : choisissez une autre classe d\'expédition.');
        }
        const target = await ShippingClass.findById(rawTarget).select('_id').lean();
        if (!target) return failReassign(400, 'Classe de réaffectation introuvable.');
        newClassId = target._id;
      }
    } else if (rawTarget && rawTarget !== 'none'
      && mongoose.Types.ObjectId.isValid(rawTarget) && rawTarget !== String(classId)) {
      // Aucun produit, mais une cible a quand même été fournie → on la respecte.
      const target = await ShippingClass.findById(rawTarget).select('_id').lean();
      if (target) newClassId = target._id;
    }

    // Réaffecter les produits ET les catégories qui pointent sur cette classe,
    // pour ne laisser aucune référence orpheline.
    await Product.updateMany({ shippingClassId: objId }, { $set: { shippingClassId: newClassId } });
    await Category.updateMany({ shippingClassId: objId }, { $set: { shippingClassId: newClassId } });

    await ShippingClass.findByIdAndDelete(classId);

    const okMsg = usedCount > 0
      ? `Classe supprimée. ${usedCount} produit(s) réaffecté(s).`
      : 'Classe d\'expédition supprimée.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: okMsg, data: { deletedIds: [classId] } });
    return res.redirect('/admin/expedition');
  } catch (err) {
    return next(err);
  }
}

async function getAdminProductOptionTemplatesPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const successMessage = req.session.adminProductOptionTemplateSuccess || null;
    const errorMessage = req.session.adminProductOptionTemplateError || null;

    delete req.session.adminProductOptionTemplateSuccess;
    delete req.session.adminProductOptionTemplateError;

    if (!dbConnected) {
      return res.render('admin/product-options', {
        title: 'Admin - Options produit',
        dbConnected,
        successMessage: null,
        errorMessage: "La base de données n'est pas disponible.",
        templates: [],
      });
    }

    const templates = await listProductOptionTemplates({ includeInactive: true });
    return res.render('admin/product-options', {
      title: 'Admin - Options produit',
      dbConnected,
      successMessage,
      errorMessage,
      templates,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCreateProductOptionTemplate(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminProductOptionTemplateError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/catalogue/options');
    }

    const parsed = parseProductOptionTemplatePayload(req.body);
    if (!parsed.ok) {
      req.session.adminProductOptionTemplateError = parsed.error || 'Option invalide.';
      return res.redirect('/admin/catalogue/options');
    }

    const count = await ProductOptionTemplate.countDocuments({});
    await ProductOptionTemplate.create({
      ...parsed.templateData,
      isActive: true,
      sortOrder: count,
    });

    req.session.adminProductOptionTemplateSuccess = 'Option réutilisable créée.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Option réutilisable créée.' });
    return res.redirect('/admin/catalogue/options');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminProductOptionTemplateError = 'Une option réutilisable existe déjà avec cette clé.';
      return res.redirect('/admin/catalogue/options');
    }
    return next(err);
  }
}

async function postAdminUpdateProductOptionTemplate(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { templateId } = req.params;

    if (!dbConnected) {
      req.session.adminProductOptionTemplateError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/catalogue/options');
    }

    if (!mongoose.Types.ObjectId.isValid(templateId)) {
      req.session.adminProductOptionTemplateError = 'Option réutilisable introuvable.';
      return res.redirect('/admin/catalogue/options');
    }

    const parsed = parseProductOptionTemplatePayload(req.body);
    if (!parsed.ok) {
      req.session.adminProductOptionTemplateError = parsed.error || 'Option invalide.';
      return res.redirect('/admin/catalogue/options');
    }

    await ProductOptionTemplate.findByIdAndUpdate(templateId, {
      $set: parsed.templateData,
    });

    req.session.adminProductOptionTemplateSuccess = 'Option réutilisable mise à jour.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Option réutilisable mise à jour.' });
    return res.redirect('/admin/catalogue/options');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminProductOptionTemplateError = 'Une option réutilisable existe déjà avec cette clé.';
      return res.redirect('/admin/catalogue/options');
    }
    return next(err);
  }
}

async function postAdminToggleProductOptionTemplate(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { templateId } = req.params;

    if (!dbConnected) {
      req.session.adminProductOptionTemplateError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/catalogue/options');
    }

    if (!mongoose.Types.ObjectId.isValid(templateId)) {
      req.session.adminProductOptionTemplateError = 'Option réutilisable introuvable.';
      return res.redirect('/admin/catalogue/options');
    }

    const existing = await ProductOptionTemplate.findById(templateId);
    if (!existing) {
      req.session.adminProductOptionTemplateError = 'Option réutilisable introuvable.';
      return res.redirect('/admin/catalogue/options');
    }

    existing.isActive = existing.isActive === false;
    await existing.save();

    req.session.adminProductOptionTemplateSuccess = existing.isActive
      ? 'Option réutilisable réactivée.'
      : 'Option réutilisable désactivée.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Statut modifié.', data: { id: templateId, isActive: existing.isActive } });
    return res.redirect('/admin/catalogue/options');
  } catch (err) {
    return next(err);
  }
}

async function getAdminNewProductPage(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;

  const errorMessage = req.session.adminShippingClassError || null;
  delete req.session.adminShippingClassError;

  const categories = dbConnected
    ? await Category.find({ isActive: true })
        .sort({ sortOrder: 1, name: 1 })
        .select('_id name')
        .lean()
    : [];

  const compatIndex = dbConnected
    ? await getCompatibilityIndex()
    : { makes: [], modelsByMake: {} };

  const shippingClasses = dbConnected
    ? await ShippingClass.find({})
        .sort({ sortOrder: 1, name: 1 })
        .select('_id name isActive isDefault')
        .lean()
    : [];

  const productOptionTemplates = dbConnected
    ? await listProductOptionTemplates({ includeInactive: true })
    : [];

  const infoBlocksLibrary = dbConnected ? await listInfoBlocks({ includeInactive: false }) : [];

  return res.render('admin/product', {
    title: 'Admin - Nouveau produit',
    dbConnected,
    mode: 'new',
    errorMessage,
    form: {
      name: '',
      slug: '',
      sku: '',
      engineCode: '',
      brand: '',
      category: '',
      shippingClassId: '',
      shippingDelayText: '',
      compatibleReferences: '',
      accessories: '',
      price: '',
      compareAtPrice: '',
      cost: '',
      inStock: true,
      vatRecoverable: false,
      stockQty: '',
      imageUrl: '',
      badgeTopLeft: '',
      badgeCondition: '',
      badge1: '',
      badge2: '',
      badge3: '',
      badge4: '',
      galleryUrls: '',
      shortDescription: '',
      description: '',
      keyPoints: '',
      specs: '',
      optionsJson: '',
      reconditioningSteps: '',
      compatibility: '',
      faqs: '',
      relatedBlogPostIds: '',
      videoUrl: '',
      metaTitle: '',
      metaDescription: '',
      consigneEnabled: false,
      consigneAmount: '',
      consigneDelayDays: '30',
      consigneChargeUpfront: false,
      inclusions: '',
      exclusions: '',
      warrantyMonths: '',
      warrantyText: '',
      showKeyPoints: true,
      showSpecs: true,
      showReconditioning: true,
      showCompatibility: true,
      showFaq: true,
      showVideo: true,
      showSupportBox: true,
      showRelatedProducts: true,
    },
    seoAssistant: buildProductSeoAssistant({
      form: {
        name: '',
        sku: '',
        engineCode: '',
        brand: '',
        category: '',
        imageUrl: '',
        galleryUrls: '',
        shortDescription: '',
        description: '',
        faqs: '',
        compatibility: '',
        metaTitle: '',
        metaDescription: '',
      },
      mode: 'new',
      productId: null,
    }),
    categories,
    shippingClasses: shippingClasses.map((c) => ({
      id: String(c._id),
      name: c.name || '',
      isActive: c.isActive !== false,
      isDefault: c.isDefault === true,
    })),
    productOptionTemplates,
    infoBlocksLibrary,
    selectedInfoBlockIds: [],
    compatIndex,
    productId: null,
    latestAiDraftJob: null,
    ...buildAiProfileViewData(),
  });
}

async function postAdminCreateProduct(req, res, next) {
  let savedUploads = [];

  try {
    const dbConnected = mongoose.connection.readyState === 1;

    const compatIndex = dbConnected
      ? await getCompatibilityIndex()
      : { makes: [], modelsByMake: {} };

    const productOptionTemplates = dbConnected
      ? await listProductOptionTemplates({ includeInactive: true })
      : [];

    const form = {
      name: getTrimmedString(req.body.name),
      slug: getTrimmedString(req.body.slug),
      sku: getTrimmedString(req.body.sku),
      engineCode: getTrimmedString(req.body.engineCode),
      brand: getTrimmedString(req.body.brand),
      category: getTrimmedString(req.body.category),
      shippingClassId: getTrimmedString(req.body.shippingClassId),
      shippingDelayText: getTrimmedString(req.body.shippingDelayText),
      compatibleReferences: getTrimmedString(req.body.compatibleReferences),
      accessories: getTrimmedString(req.body.accessories),
      price: getTrimmedString(req.body.price),
      compareAtPrice: getTrimmedString(req.body.compareAtPrice),
      cost: getTrimmedString(req.body.cost),
      inStock: req.body.inStock === 'on' || req.body.inStock === 'true',
      vatRecoverable: req.body.vatRecoverable === 'on' || req.body.vatRecoverable === 'true',
      // Statut de publication : publié par défaut (sauf « brouillon » explicite).
      isPublished: req.body.isPublished !== 'false',
      stockQty: getTrimmedString(req.body.stockQty),
      imageUrl: getTrimmedString(req.body.imageUrl),
      badgeTopLeft: getTrimmedString(req.body.badgeTopLeft),
      badgeCondition: getTrimmedString(req.body.badgeCondition),
      badge1: getTrimmedString(req.body.badge1),
      badge2: getTrimmedString(req.body.badge2),
      badge3: getTrimmedString(req.body.badge3),
      badge4: getTrimmedString(req.body.badge4),
      galleryUrls: getTrimmedString(req.body.galleryUrls),
      galleryTypes: getTrimmedString(req.body.galleryTypes),
      shortDescription: getTrimmedString(req.body.shortDescription),
      description: getTrimmedString(req.body.description),
      keyPoints: getTrimmedString(req.body.keyPoints),
      specs: getTrimmedString(req.body.specs),
      specType: getTrimmedString(req.body.specType),
      specProgrammation: getTrimmedString(req.body.specProgrammation),
      optionsJson: getTrimmedString(req.body.optionsJson),
      reconditioningSteps: getTrimmedString(req.body.reconditioningSteps),
      compatibility: getTrimmedString(req.body.compatibility),
      faqs: getTrimmedString(req.body.faqs),
      relatedBlogPostIds: getTrimmedString(req.body.relatedBlogPostIds),
      videoUrl: getTrimmedString(req.body.videoUrl),
      metaTitle: getTrimmedString(req.body.metaTitle),
      metaDescription: getTrimmedString(req.body.metaDescription),
      seoIndexOverride: seoIndexPolicy.normaliserOverride(req.body.seoIndexOverride),
      consigneEnabled: req.body.consigneEnabled === 'on' || req.body.consigneEnabled === 'true',
      consigneChargeUpfront: req.body.consigneChargeUpfront === 'on' || req.body.consigneChargeUpfront === 'true',
      consigneAmount: getTrimmedString(req.body.consigneAmount),
      consigneDelayDays: getTrimmedString(req.body.consigneDelayDays),
      inclusions: getTrimmedString(req.body.inclusions),
      exclusions: getTrimmedString(req.body.exclusions),
      warrantyMonths: getTrimmedString(req.body.warrantyMonths),
      warrantyText: getTrimmedString(req.body.warrantyText),
      showKeyPoints: req.body.showKeyPoints === 'on' || req.body.showKeyPoints === 'true',
      showSpecs: req.body.showSpecs === 'on' || req.body.showSpecs === 'true',
      showReconditioning: req.body.showReconditioning === 'on' || req.body.showReconditioning === 'true',
      showCompatibility: req.body.showCompatibility === 'on' || req.body.showCompatibility === 'true',
      showFaq: req.body.showFaq === 'on' || req.body.showFaq === 'true',
      showVideo: req.body.showVideo === 'on' || req.body.showVideo === 'true',
      showSupportBox: req.body.showSupportBox === 'on' || req.body.showSupportBox === 'true',
      showRelatedProducts: req.body.showRelatedProducts === 'on' || req.body.showRelatedProducts === 'true',
    };

    const hasSectionsInputs =
      Object.prototype.hasOwnProperty.call(req.body, 'showKeyPoints') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showSpecs') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showReconditioning') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showCompatibility') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showFaq') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showVideo') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showSupportBox') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showRelatedProducts');

    if (req.uploadError) {
      cleanupUploadedFiles(req);

      const shippingClasses = dbConnected
        ? await ShippingClass.find({})
            .sort({ sortOrder: 1, name: 1 })
            .select('_id name isActive isDefault')
            .lean()
        : [];

      return res.status(400).render('admin/product', {
        title: 'Admin - Nouveau produit',
        dbConnected,
        mode: 'new',
        errorMessage: req.uploadError,
        form,
        seoAssistant: buildProductSeoAssistant({ form, mode: 'new', productId: null }),
        categories: dbConnected
          ? await Category.find({ isActive: true })
              .sort({ sortOrder: 1, name: 1 })
              .select('_id name')
              .lean()
          : [],
        shippingClasses: shippingClasses.map((c) => ({
          id: String(c._id),
          name: c.name || '',
          isActive: c.isActive !== false,
          isDefault: c.isDefault === true,
        })),
        productOptionTemplates,
        compatIndex,
        productId: null,
      });
    }

    if (!dbConnected) {
      cleanupUploadedFiles(req);

      return res.status(503).render('admin/product', {
        title: 'Admin - Nouveau produit',
        dbConnected,
        mode: 'new',
        errorMessage: "La base de données n'est pas disponible.",
        form,
        seoAssistant: buildProductSeoAssistant({ form, mode: 'new', productId: null }),
        categories: [],
        shippingClasses: [],
        productOptionTemplates,
        compatIndex,
        productId: null,
      });
    }

    let shippingClassId = null;
    if (form.shippingClassId) {
      if (!mongoose.Types.ObjectId.isValid(form.shippingClassId)) {
        cleanupUploadedFiles(req);
        req.session.adminShippingClassError = 'Classe d’expédition invalide.';
        return res.redirect('/admin/catalogue/nouveau');
      }
      const exists = await ShippingClass.findById(form.shippingClassId).select('_id').lean();
      if (!exists) {
        cleanupUploadedFiles(req);
        req.session.adminShippingClassError = 'Classe d’expédition introuvable.';
        return res.redirect('/admin/catalogue/nouveau');
      }
      shippingClassId = new mongoose.Types.ObjectId(form.shippingClassId);
    }

    const priceCents = parsePriceToCents(form.price);
    const compareAtPriceCents = form.compareAtPrice ? parsePriceToCents(form.compareAtPrice) : null;
    const costCents = form.cost ? parsePriceToCents(form.cost) : null;
    const consigneAmountCentsRaw = form.consigneAmount ? parsePriceToCents(form.consigneAmount) : 0;
    const consigneAmountCents = consigneAmountCentsRaw === null ? null : consigneAmountCentsRaw;
    const consigneDelayDays = clampInt(form.consigneDelayDays || '30', { min: 0, max: 3650, fallback: 30 });
    const parsedStock = parseStockQty(form.stockQty);
    const parsedOptions = productOptions.parseProductOptionsJson(form.optionsJson);
    const hasMainImage = !!(getTrimmedString(form.imageUrl) || (Array.isArray(req.files) && req.files.length) || req.file);
    const requiredContentError = getRequiredProductContentError({ form, hasMainImage });

    if (!form.name || priceCents === null || (form.compareAtPrice && compareAtPriceCents === null) || consigneAmountCents === null || !parsedStock.ok || !parsedOptions.ok || requiredContentError) {
      cleanupUploadedFiles(req);

      const shippingClasses = await ShippingClass.find({})
        .sort({ sortOrder: 1, name: 1 })
        .select('_id name isActive isDefault')
        .lean();

      return res.status(400).render('admin/product', {
        title: 'Admin - Nouveau produit',
        dbConnected,
        mode: 'new',
        errorMessage: !parsedStock.ok
          ? 'Merci de renseigner une quantité de stock valide (0 ou plus), ou laisse vide.'
          : !parsedOptions.ok
            ? (parsedOptions.error || 'Options invalides.')
          : requiredContentError
            ? requiredContentError
          : form.compareAtPrice && compareAtPriceCents === null
            ? 'Le prix barré est invalide.'
            : consigneAmountCents === null
              ? 'Le montant de consigne est invalide.'
              : 'Merci de renseigner au minimum un nom et un prix valide.',
        form,
        seoAssistant: buildProductSeoAssistant({ form, mode: 'new', productId: null }),
        categories: dbConnected
          ? await Category.find({ isActive: true })
              .sort({ sortOrder: 1, name: 1 })
              .select('_id name')
              .lean()
          : [],
        shippingClasses: shippingClasses.map((c) => ({
          id: String(c._id),
          name: c.name || '',
          isActive: c.isActive !== false,
          isDefault: c.isDefault === true,
        })),
        productOptionTemplates,
        compatIndex,
        productId: null,
      });
    }

    const stockQty = parsedStock.qty;
    const inStock = stockQty !== null ? stockQty > 0 : form.inStock;

    const galleryUrlsFromForm = parseLinesToArray(form.galleryUrls);
    const galleryTypesFromForm = parseLinesToArray(form.galleryTypes);
    const keyPoints = parseLinesToArray(form.keyPoints);
    const specs = parsePairsFromLines(form.specs);
    if (Object.prototype.hasOwnProperty.call(req.body, 'specType')) {
      upsertSpecPair(specs, 'type', 'Type', form.specType);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'specProgrammation')) {
      upsertSpecPair(specs, 'programmation', 'Programmation', form.specProgrammation);
    }
    const reconditioningSteps = parseStepsFromLines(form.reconditioningSteps);
    const compatibility = parseCompatibilityFromLines(form.compatibility);
    const faqs = parseFaqsFromLines(form.faqs);
    const relatedBlogPostIds = parseObjectIdListFromLines(form.relatedBlogPostIds);
    const compatibleReferences = parseLinesToArray(form.compatibleReferences);
    const accessories = parseLinesToArray(form.accessories).filter((v) => mongoose.Types.ObjectId.isValid(v));
    const inclusions = parseLinesToArray(form.inclusions);
    const exclusions = parseLinesToArray(form.exclusions);
    const warrantyMonths = Math.max(0, parseInt(form.warrantyMonths, 10) || 0);
    const warrantyText = form.warrantyText || '';

    const baseSlug = slugNouvelleFiche(form.slug, form.name);

    const slugCollision = await Product.findOne({ slug: baseSlug }).select('_id').lean();
    if (slugCollision) {
      cleanupUploadedFiles(req);

      const shippingClasses = await ShippingClass.find({})
        .sort({ sortOrder: 1, name: 1 })
        .select('_id name isActive isDefault')
        .lean();

      return res.status(400).render('admin/product', {
        title: 'Admin - Nouveau produit',
        dbConnected,
        mode: 'new',
        errorMessage: 'Ce slug est déjà utilisé par un autre produit. Merci de choisir un slug unique.',
        form,
        seoAssistant: buildProductSeoAssistant({ form, mode: 'new', productId: null }),
        categories: dbConnected
          ? await Category.find({ isActive: true })
              .sort({ sortOrder: 1, name: 1 })
              .select('_id name')
              .lean()
          : [],
        shippingClasses: shippingClasses.map((c) => ({
          id: String(c._id),
          name: c.name || '',
          isActive: c.isActive !== false,
          isDefault: c.isDefault === true,
        })),
        productOptionTemplates,
        compatIndex,
        productId: null,
      });
    }

    const uploadedFiles = Array.isArray(req.files)
      ? req.files
      : req.file
        ? [req.file]
        : [];

    savedUploads = [];
    for (const f of uploadedFiles) {
      if (!f || !f.buffer) continue;
      const saved = await mediaStorage.saveMulterFile(f, {
        metadata: { scope: 'product' },
        fallbackPrefix: 'product',
      });
      savedUploads.push(saved);
    }

    // Sélectionne la première IMAGE uploadée pour l'image principale (jamais une vidéo).
    let mainUploadIdx = -1;
    for (let i = 0; i < uploadedFiles.length; i++) {
      const f = uploadedFiles[i];
      if (f && f.mimetype && f.mimetype.startsWith('image/')) {
        mainUploadIdx = i;
        break;
      }
    }
    const uploadedImageUrl = (mainUploadIdx >= 0 && savedUploads[mainUploadIdx]) ? savedUploads[mainUploadIdx].url : '';
    const imageUrl = uploadedImageUrl || form.imageUrl;

    // Tous les uploads sauf l'image principale vont dans la galerie.
    const extraGalleryUrls = savedUploads
      .filter((_, i) => i !== mainUploadIdx)
      .map((s) => s.url);
    const extraGalleryTypes = uploadedFiles
      .filter((_, i) => i !== mainUploadIdx)
      .map((f) => (f && f.mimetype && f.mimetype.startsWith('video/')) ? 'video' : 'image');
    const galleryUrls = [...galleryUrlsFromForm, ...extraGalleryUrls];
    const galleryTypes = galleryUrlsFromForm.map((_, i) => (galleryTypesFromForm[i] === 'video' ? 'video' : 'image'))
      .concat(extraGalleryTypes);

    const resolvedInfoBlockIds = await resolveInfoBlockIds(req.body.infoBlockIds);

    const createData = {
      name: form.name,
      sku: form.sku,
      engineCode: form.engineCode,
      brand: form.brand,
      slug: baseSlug,
      category: form.category || 'Autre',
      shippingClassId,
      shippingDelayText: form.shippingDelayText,
      compatibleReferences,
      accessories,
      priceCents,
      vatRecoverable: form.vatRecoverable === true,
      isPublished: form.isPublished === true,
      compareAtPriceCents,
      costCents,
      options: parsedOptions.ok ? parsedOptions.options : [],
      optionTemplateIds: extractProductOptionTemplateObjectIds(parsedOptions.ok ? parsedOptions.options : []),
      infoBlockIds: resolvedInfoBlockIds,
      consigne: {
        enabled: form.consigneEnabled === true && (Number.isFinite(consigneAmountCents) ? consigneAmountCents : 0) > 0,
        amountCents: Number.isFinite(consigneAmountCents) ? consigneAmountCents : 0,
        delayDays: consigneDelayDays,
        chargeUpfront: form.consigneChargeUpfront === true,
      },
      inStock,
      stockQty,
      imageUrl,
      badges: {
        topLeft: form.badgeTopLeft,
        condition: form.badgeCondition,
        cards: [form.badge1, form.badge2, form.badge3, form.badge4].map((s) => getTrimmedString(s)).filter(Boolean).slice(0, 4),
      },
      galleryUrls,
      galleryTypes,
      shortDescription: form.shortDescription,
      description: form.description,
      keyPoints,
      specs,
      inclusions,
      exclusions,
      warranty: { months: warrantyMonths, text: warrantyText },
      reconditioningSteps,
      compatibility,
      faqs,
      relatedBlogPostIds,
      media: {
        videoUrl: form.videoUrl,
      },
      seo: {
        metaTitle: form.metaTitle,
        metaDescription: form.metaDescription,
        /* Rien d'écrit tant que le choix reste « Automatique ». */
        ...(form.seoIndexOverride ? { indexOverride: form.seoIndexOverride } : {}),
      },
    };

    createData.sections = hasSectionsInputs
      ? {
          showKeyPoints: form.showKeyPoints,
          showSpecs: form.showSpecs,
          showReconditioning: form.showReconditioning,
          showCompatibility: form.showCompatibility,
          showFaq: form.showFaq,
          showVideo: form.showVideo,
          showSupportBox: form.showSupportBox,
          showRelatedProducts: form.showRelatedProducts,
        }
      : {
          showKeyPoints: true,
          showSpecs: true,
          showReconditioning: true,
          showCompatibility: true,
          showFaq: true,
          showVideo: true,
          showSupportBox: true,
          showRelatedProducts: true,
        };

    createData.technicalDocs = await saveUploadedTechnicalDocs(req, null);

    await Product.create(createData);

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Produit créé.' });
    return res.redirect('/admin/catalogue');
  } catch (err) {
    for (const saved of Array.isArray(savedUploads) ? savedUploads : []) {
      if (!saved || !saved.url) continue;
      await mediaStorage.deleteFromUrl(saved.url);
    }
    return next(err);
  }
}

async function getAdminEditProductPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { productId } = req.params;
    scheduleProductDraftQueue();

    if (!dbConnected) {
      return res.status(503).render('admin/product', {
        title: 'Admin - Produit',
        dbConnected,
        mode: 'edit',
        errorMessage: "La base de données n'est pas disponible.",
        form: null,
        seoAssistant: null,
        categories: [],
        shippingClasses: [],
        productOptionTemplates: [],
        compatIndex: { makes: [], modelsByMake: {} },
        productId: null,
        latestAiDraftJob: null,
        ...buildAiProfileViewData(),
      });
    }

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const product = await Product.findById(productId).lean();

    if (!product) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const categories = dbConnected
      ? await Category.find({ isActive: true })
          .sort({ sortOrder: 1, name: 1 })
          .select('_id name')
          .lean()
      : [];

    const shippingClassId = product && product.shippingClassId ? String(product.shippingClassId) : '';
    const shippingClasses = dbConnected
      ? await ShippingClass.find(shippingClassId ? { $or: [{ isActive: true }, { _id: product.shippingClassId }] } : { isActive: true })
          .sort({ sortOrder: 1, name: 1 })
          .select('_id name isActive isDefault')
          .lean()
      : [];

    const productOptionTemplates = dbConnected
      ? await listProductOptionTemplates({ includeInactive: true })
      : [];

    const compatIndex = dbConnected
      ? await getCompatibilityIndex()
      : { makes: [], modelsByMake: {} };

    // Blocs d'information : bibliothèque (actifs) + sélection de la fiche.
    // Si la fiche n'a encore aucun bloc, pré-sélection par catégorie.
    const infoBlocksLibrary = dbConnected ? await listInfoBlocks({ includeInactive: false }) : [];
    const storedInfoBlockIds = Array.isArray(product.infoBlockIds) ? product.infoBlockIds.map((id) => String(id)) : [];
    const selectedInfoBlockIds = storedInfoBlockIds.length
      ? storedInfoBlockIds
      : defaultInfoBlockIdsForCategory(product.category, infoBlocksLibrary);

    const adminUserId = getAdminUserIdFromRequest(req);
    const latestAiDraftJobDoc = await ProductDraftGeneration.findOne({
      productId: product._id,
      adminUserId: adminUserId || null,
    })
      .sort({ createdAt: -1 })
      .lean();

    const errorMessage = req.session.adminShippingClassError || null;
    delete req.session.adminShippingClassError;

    return res.render('admin/product', {
      title: `Admin - ${product.name}`,
      dbConnected,
      mode: 'edit',
      errorMessage,
      technicalDocs: Array.isArray(product.technicalDocs) ? product.technicalDocs : [],
      form: {
        name: product.name || '',
        slug: product.slug || '',
        sku: product.sku || '',
        engineCode: product.engineCode || '',
        brand: product.brand || '',
        category: product.category || '',
        shippingClassId,
        shippingDelayText: product.shippingDelayText || '',
        compatibleReferences: Array.isArray(product.compatibleReferences) ? product.compatibleReferences.filter(Boolean).join('\n') : '',
        accessories: Array.isArray(product.accessories) ? product.accessories.map(String).filter(Boolean).join('\n') : '',
        price: formatPriceForInput(product.priceCents),
        compareAtPrice: formatPriceForInput(product.compareAtPriceCents),
        cost: formatPriceForInput(product.costCents),
        inStock: product.inStock !== false,
        vatRecoverable: product.vatRecoverable === true,
        isPublished: product.isPublished !== false,
        stockQty: Number.isFinite(product.stockQty) ? String(product.stockQty) : '',
        imageUrl: product.imageUrl || '',
        badgeTopLeft: product.badges && product.badges.topLeft ? product.badges.topLeft : '',
        badgeCondition: product.badges && product.badges.condition ? product.badges.condition : '',
        badge1: product.badges && Array.isArray(product.badges.cards) && product.badges.cards[0] ? product.badges.cards[0] : '',
        badge2: product.badges && Array.isArray(product.badges.cards) && product.badges.cards[1] ? product.badges.cards[1] : '',
        badge3: product.badges && Array.isArray(product.badges.cards) && product.badges.cards[2] ? product.badges.cards[2] : '',
        badge4: product.badges && Array.isArray(product.badges.cards) && product.badges.cards[3] ? product.badges.cards[3] : '',
        galleryUrls: Array.isArray(product.galleryUrls) ? product.galleryUrls.filter(Boolean).join('\n') : '',
        // Tableau parallèle aligné sur galleryUrls (image|video). Reconstitue '' pour les indices manquants
        // (anciens produits sans galleryTypes) — le client mappera 'image' par défaut.
        galleryTypes: (function () {
          var urls = Array.isArray(product.galleryUrls) ? product.galleryUrls.filter(Boolean) : [];
          var types = Array.isArray(product.galleryTypes) ? product.galleryTypes : [];
          return urls.map(function (_, i) { return types[i] === 'video' ? 'video' : 'image'; }).join('\n');
        })(),
        shortDescription: product.shortDescription || '',
        description: product.description || '',
        keyPoints: Array.isArray(product.keyPoints) ? product.keyPoints.filter(Boolean).join('\n') : '',
        inclusions: Array.isArray(product.inclusions) ? product.inclusions.filter(Boolean).join('\n') : '',
        exclusions: Array.isArray(product.exclusions) ? product.exclusions.filter(Boolean).join('\n') : '',
        warrantyMonths: product.warranty && product.warranty.months ? String(product.warranty.months) : '',
        warrantyText: (product.warranty && product.warranty.text) || '',
        specs: Array.isArray(product.specs)
          ? product.specs
              .filter((s) => s && (s.label || s.value))
              .map((s) => `${s.label || ''}: ${s.value || ''}`.trim())
              .join('\n')
          : '',
        optionsJson: Array.isArray(product.options) ? JSON.stringify(product.options, null, 2) : '',
        reconditioningSteps: Array.isArray(product.reconditioningSteps)
          ? product.reconditioningSteps
              .filter((s) => s && (s.title || s.description))
              .map((s) => `${s.title || ''}: ${s.description || ''}`.trim())
              .join('\n')
          : '',
        compatibility: formatCompatibilityLines(product.compatibility),
        faqs: Array.isArray(product.faqs)
          ? product.faqs
              .filter((f) => f && (f.question || f.answer))
              .map((f) => `${f.question || ''} | ${f.answer || ''}`.trim())
              .join('\n')
          : '',
        relatedBlogPostIds: Array.isArray(product.relatedBlogPostIds)
          ? product.relatedBlogPostIds.map((id) => String(id)).join('\n')
          : '',
        videoUrl: product.media && product.media.videoUrl ? product.media.videoUrl : '',
        metaTitle: product.seo && product.seo.metaTitle ? product.seo.metaTitle : '',
        metaDescription: product.seo && product.seo.metaDescription ? product.seo.metaDescription : '',
        seoIndexOverride: seoIndexPolicy.normaliserOverride(product.seo && product.seo.indexOverride),
        consigneEnabled: !!(product.consigne && product.consigne.enabled),
        consigneAmount: formatPriceForInput(product.consigne && Number.isFinite(product.consigne.amountCents) ? product.consigne.amountCents : 0),
        consigneDelayDays: String(product.consigne && Number.isFinite(product.consigne.delayDays) ? product.consigne.delayDays : 30),
        consigneChargeUpfront: !!(product.consigne && product.consigne.chargeUpfront),
        showKeyPoints: !product.sections || product.sections.showKeyPoints !== false,
        showSpecs: !product.sections || product.sections.showSpecs !== false,
        showReconditioning: !product.sections || product.sections.showReconditioning !== false,
        showCompatibility: !product.sections || product.sections.showCompatibility !== false,
        showFaq: !product.sections || product.sections.showFaq !== false,
        showVideo: !product.sections || product.sections.showVideo !== false,
        showSupportBox: !product.sections || product.sections.showSupportBox !== false,
        showRelatedProducts: !product.sections || product.sections.showRelatedProducts !== false,
      },
      seoAssistant: buildProductSeoAssistant({
        form: {
          name: product.name || '',
          sku: product.sku || '',
          engineCode: product.engineCode || '',
          brand: product.brand || '',
          category: product.category || '',
          imageUrl: product.imageUrl || '',
          galleryUrls: Array.isArray(product.galleryUrls) ? product.galleryUrls.filter(Boolean).join('\n') : '',
          shortDescription: product.shortDescription || '',
          description: product.description || '',
          faqs: Array.isArray(product.faqs)
            ? product.faqs
                .filter((f) => f && (f.question || f.answer))
                .map((f) => `${f.question || ''} | ${f.answer || ''}`.trim())
                .join('\n')
            : '',
          compatibility: formatCompatibilityLines(product.compatibility),
          metaTitle: product.seo && product.seo.metaTitle ? product.seo.metaTitle : '',
          metaDescription: product.seo && product.seo.metaDescription ? product.seo.metaDescription : '',
        },
        mode: 'edit',
        productId: String(product._id),
      }),
      categories,
      shippingClasses: shippingClasses.map((c) => ({
        id: String(c._id),
        name: c.name || '',
        isActive: c.isActive !== false,
        isDefault: c.isDefault === true,
      })),
      productOptionTemplates,
      infoBlocksLibrary,
      selectedInfoBlockIds,
      compatIndex,
      productId: String(product._id),
      seoIndexState: seoIndexPolicy.etatProduitPourAdmin(product),
      latestAiDraftJob: buildProductDraftJobView(latestAiDraftJobDoc, { includeDraft: true }),
      ...buildAiProfileViewData(),
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminUpdateProduct(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { productId } = req.params;

    const compatIndex = dbConnected
      ? await getCompatibilityIndex()
      : { makes: [], modelsByMake: {} };

    const productOptionTemplates = dbConnected
      ? await listProductOptionTemplates({ includeInactive: true })
      : [];

    const removeMainImage = req.body.removeMainImage === 'true' || req.body.removeMainImage === 'on';

    const form = {
      name: getTrimmedString(req.body.name),
      slug: getTrimmedString(req.body.slug),
      sku: getTrimmedString(req.body.sku),
      engineCode: getTrimmedString(req.body.engineCode),
      brand: getTrimmedString(req.body.brand),
      category: getTrimmedString(req.body.category),
      shippingClassId: getTrimmedString(req.body.shippingClassId),
      shippingDelayText: getTrimmedString(req.body.shippingDelayText),
      compatibleReferences: getTrimmedString(req.body.compatibleReferences),
      accessories: getTrimmedString(req.body.accessories),
      price: getTrimmedString(req.body.price),
      compareAtPrice: getTrimmedString(req.body.compareAtPrice),
      cost: getTrimmedString(req.body.cost),
      inStock: req.body.inStock === 'on' || req.body.inStock === 'true',
      vatRecoverable: req.body.vatRecoverable === 'on' || req.body.vatRecoverable === 'true',
      // Statut de publication : publié par défaut (sauf « brouillon » explicite).
      isPublished: req.body.isPublished !== 'false',
      stockQty: getTrimmedString(req.body.stockQty),
      imageUrl: getTrimmedString(req.body.imageUrl),
      badgeTopLeft: getTrimmedString(req.body.badgeTopLeft),
      badgeCondition: getTrimmedString(req.body.badgeCondition),
      badge1: getTrimmedString(req.body.badge1),
      badge2: getTrimmedString(req.body.badge2),
      badge3: getTrimmedString(req.body.badge3),
      badge4: getTrimmedString(req.body.badge4),
      galleryUrls: getTrimmedString(req.body.galleryUrls),
      galleryTypes: getTrimmedString(req.body.galleryTypes),
      /* Ordre complet des photos et vidéos (JSON), envoyé par l'écran photos :
         sans lui, une photo ajoutée ne pouvait pas devenir la principale. */
      mediaOrder: typeof req.body.mediaOrder === 'string' ? req.body.mediaOrder : '',
      shortDescription: getTrimmedString(req.body.shortDescription),
      description: getTrimmedString(req.body.description),
      keyPoints: getTrimmedString(req.body.keyPoints),
      specs: getTrimmedString(req.body.specs),
      specType: getTrimmedString(req.body.specType),
      specProgrammation: getTrimmedString(req.body.specProgrammation),
      optionsJson: getTrimmedString(req.body.optionsJson),
      reconditioningSteps: getTrimmedString(req.body.reconditioningSteps),
      compatibility: getTrimmedString(req.body.compatibility),
      faqs: getTrimmedString(req.body.faqs),
      relatedBlogPostIds: getTrimmedString(req.body.relatedBlogPostIds),
      videoUrl: getTrimmedString(req.body.videoUrl),
      metaTitle: getTrimmedString(req.body.metaTitle),
      metaDescription: getTrimmedString(req.body.metaDescription),
      seoIndexOverride: seoIndexPolicy.normaliserOverride(req.body.seoIndexOverride),
      consigneEnabled: req.body.consigneEnabled === 'on' || req.body.consigneEnabled === 'true',
      consigneChargeUpfront: req.body.consigneChargeUpfront === 'on' || req.body.consigneChargeUpfront === 'true',
      consigneAmount: getTrimmedString(req.body.consigneAmount),
      consigneDelayDays: getTrimmedString(req.body.consigneDelayDays),
      inclusions: getTrimmedString(req.body.inclusions),
      exclusions: getTrimmedString(req.body.exclusions),
      warrantyMonths: getTrimmedString(req.body.warrantyMonths),
      warrantyText: getTrimmedString(req.body.warrantyText),
      showKeyPoints: req.body.showKeyPoints === 'on' || req.body.showKeyPoints === 'true',
      showSpecs: req.body.showSpecs === 'on' || req.body.showSpecs === 'true',
      showReconditioning: req.body.showReconditioning === 'on' || req.body.showReconditioning === 'true',
      showCompatibility: req.body.showCompatibility === 'on' || req.body.showCompatibility === 'true',
      showFaq: req.body.showFaq === 'on' || req.body.showFaq === 'true',
      showVideo: req.body.showVideo === 'on' || req.body.showVideo === 'true',
      showSupportBox: req.body.showSupportBox === 'on' || req.body.showSupportBox === 'true',
      showRelatedProducts: req.body.showRelatedProducts === 'on' || req.body.showRelatedProducts === 'true',
    };

    const hasKeyPoints = Object.prototype.hasOwnProperty.call(req.body, 'keyPoints');
    const hasSpecs = Object.prototype.hasOwnProperty.call(req.body, 'specs');
    const hasSectionsInputs =
      Object.prototype.hasOwnProperty.call(req.body, 'showKeyPoints') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showSpecs') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showReconditioning') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showCompatibility') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showFaq') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showVideo') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showSupportBox') ||
      Object.prototype.hasOwnProperty.call(req.body, 'showRelatedProducts');

    if (!dbConnected) {
      cleanupUploadedFiles(req);

      return res.status(503).render('admin/product', {
        title: 'Admin - Produit',
        dbConnected,
        mode: 'edit',
        errorMessage: "La base de données n'est pas disponible.",
        form,
        seoAssistant: buildProductSeoAssistant({ form, mode: 'edit', productId }),
        shippingClasses: [],
        productOptionTemplates,
        compatIndex,
        productId: null,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      cleanupUploadedFiles(req);

      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const existing = await Product.findById(productId).select('_id imageUrl slug galleryUrls seo.indexOverride').lean();
    if (!existing) {
      cleanupUploadedFiles(req);

      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    if (req.uploadError) {
      cleanupUploadedFiles(req);

      const shippingClasses = await ShippingClass.find({ isActive: true })
        .sort({ sortOrder: 1, name: 1 })
        .select('_id name isActive isDefault')
        .lean();

      return res.status(400).render('admin/product', {
        title: 'Admin - Produit',
        dbConnected,
        mode: 'edit',
        errorMessage: req.uploadError,
        form: {
          ...form,
          imageUrl: existing.imageUrl || form.imageUrl,
        },
        seoAssistant: buildProductSeoAssistant({
          form: { ...form, imageUrl: existing.imageUrl || form.imageUrl },
          mode: 'edit',
          productId,
        }),
        categories: dbConnected
          ? await Category.find({ isActive: true })
              .sort({ sortOrder: 1, name: 1 })
              .select('_id name')
              .lean()
          : [],
        shippingClasses: shippingClasses.map((c) => ({
          id: String(c._id),
          name: c.name || '',
          isActive: c.isActive !== false,
          isDefault: c.isDefault === true,
        })),
        productOptionTemplates,
        compatIndex,
        productId,
      });
    }

    const priceCents = parsePriceToCents(form.price);
    const compareAtPriceCents = form.compareAtPrice ? parsePriceToCents(form.compareAtPrice) : null;
    const costCents = form.cost ? parsePriceToCents(form.cost) : null;
    const consigneAmountCentsRaw = form.consigneAmount ? parsePriceToCents(form.consigneAmount) : 0;
    const consigneAmountCents = consigneAmountCentsRaw === null ? null : consigneAmountCentsRaw;
    const consigneDelayDays = clampInt(form.consigneDelayDays || '30', { min: 0, max: 3650, fallback: 30 });
    const parsedStock = parseStockQty(form.stockQty);
    const parsedOptions = productOptions.parseProductOptionsJson(form.optionsJson);
    const hasMainImage = !!(
      (removeMainImage ? '' : (getTrimmedString(form.imageUrl) || getTrimmedString(existing && existing.imageUrl)))
      || (Array.isArray(req.files) && req.files.length)
      || req.file
    );

    /* ── When removing the main image, auto-promote first gallery IMAGE (not video) ── */
    const galleryUrlsForCheck = parseLinesToArray(form.galleryUrls);
    const galleryTypesForCheck = parseLinesToArray(form.galleryTypes);
    let autoPromotedMainFromGallery = '';
    if (!hasMainImage && removeMainImage && galleryUrlsForCheck.length > 0) {
      for (let i = 0; i < galleryUrlsForCheck.length; i++) {
        if (galleryTypesForCheck[i] !== 'video') {
          autoPromotedMainFromGallery = galleryUrlsForCheck[i];
          break;
        }
      }
    }
    const effectiveHasMainImage = hasMainImage || !!autoPromotedMainFromGallery;

    const requiredContentError = getRequiredProductContentError({ form, hasMainImage: effectiveHasMainImage });

    if (!form.name || priceCents === null || (form.compareAtPrice && compareAtPriceCents === null) || consigneAmountCents === null || !parsedStock.ok || !parsedOptions.ok || requiredContentError) {
      cleanupUploadedFiles(req);

      const shippingClasses = await ShippingClass.find({ isActive: true })
        .sort({ sortOrder: 1, name: 1 })
        .select('_id name isActive isDefault')
        .lean();

      return res.status(400).render('admin/product', {
        title: 'Admin - Produit',
        dbConnected,
        mode: 'edit',
        errorMessage: !parsedStock.ok
          ? 'Merci de renseigner une quantité de stock valide (0 ou plus), ou laisse vide.'
          : !parsedOptions.ok
            ? (parsedOptions.error || 'Options invalides.')
          : requiredContentError
            ? requiredContentError
          : form.compareAtPrice && compareAtPriceCents === null
            ? 'Le prix barré est invalide.'
            : consigneAmountCents === null
              ? 'Le montant de consigne est invalide.'
              : 'Merci de renseigner au minimum un nom et un prix valide.',
        form: {
          ...form,
          imageUrl: existing.imageUrl || form.imageUrl,
        },
        categories: dbConnected
          ? await Category.find({ isActive: true })
              .sort({ sortOrder: 1, name: 1 })
              .select('_id name')
              .lean()
          : [],
        shippingClasses: shippingClasses.map((c) => ({
          id: String(c._id),
          name: c.name || '',
          isActive: c.isActive !== false,
          isDefault: c.isDefault === true,
        })),
        productOptionTemplates,
        compatIndex,
        productId,
      });
    }

    let shippingClassId = null;
    if (form.shippingClassId) {
      if (!mongoose.Types.ObjectId.isValid(form.shippingClassId)) {
        req.session.adminShippingClassError = 'Classe d’expédition invalide.';
        return res.redirect(`/admin/catalogue/${encodeURIComponent(String(productId))}`);
      }
      const exists = await ShippingClass.findById(form.shippingClassId).select('_id').lean();
      if (!exists) {
        req.session.adminShippingClassError = 'Classe d’expédition introuvable.';
        return res.redirect(`/admin/catalogue/${encodeURIComponent(String(productId))}`);
      }
      shippingClassId = new mongoose.Types.ObjectId(form.shippingClassId);
    }

    const uploadedFiles = Array.isArray(req.files)
      ? req.files
      : req.file
        ? [req.file]
        : [];

    const savedUploads = [];
    for (const f of uploadedFiles) {
      if (!f || !f.buffer) continue;
      const saved = await mediaStorage.saveMulterFile(f, {
        metadata: { scope: 'product' },
        fallbackPrefix: 'product',
      });
      savedUploads.push(saved);
    }
    const uploadIsVideo = (k) => !!(uploadedFiles[k] && uploadedFiles[k].mimetype && uploadedFiles[k].mimetype.startsWith('video/'));

    const stockQty = parsedStock.qty;
    const inStock = stockQty !== null ? stockQty > 0 : form.inStock;

    const galleryUrlsFromForm = parseLinesToArray(form.galleryUrls);
    const galleryTypesFromForm = parseLinesToArray(form.galleryTypes);

    /* ──────────────────────────────────────────────────────────────────
     * MÉDIAS — modèle unique, ordonné et NON DESTRUCTIF.
     * Le client envoie `mediaOrder` : la liste ORDONNÉE de toutes les tuiles
     * (index 0 = tête), chaque item = URL existante { u, t } OU upload
     * { i, t } (i = index dans les fichiers uploadés). Image principale =
     * 1re IMAGE de la liste ; le reste = galerie, dans l'ordre.
     * Repli si `mediaOrder` absent (JS off, autre client) : principale
     * conservée + galerie du formulaire + uploads en fin → un upload
     * n'écrase JAMAIS la principale, et rien n'est supprimé par erreur.
     * ────────────────────────────────────────────────────────────────── */
    let orderItems = [];
    let mediaOrderProvided = false;
    if (typeof form.mediaOrder === 'string' && form.mediaOrder.trim()) {
      try {
        const parsed = JSON.parse(form.mediaOrder);
        if (Array.isArray(parsed)) { orderItems = parsed; mediaOrderProvided = true; }
      } catch (_) { orderItems = []; }
    }
    if (!mediaOrderProvided) {
      const keptMain = removeMainImage ? '' : getTrimmedString(form.imageUrl);
      if (keptMain) orderItems.push({ u: keptMain, t: 'image' });
      galleryUrlsFromForm.forEach((u, i) => orderItems.push({ u, t: galleryTypesFromForm[i] === 'video' ? 'video' : 'image' }));
      savedUploads.forEach((_, k) => orderItems.push({ i: k, t: uploadIsVideo(k) ? 'video' : 'image' }));
    }

    const resolvedMedia = [];
    const referencedUploads = new Set();
    for (const it of orderItems) {
      if (!it || typeof it !== 'object') continue;
      if (typeof it.u === 'string' && it.u.trim()) {
        resolvedMedia.push({ url: it.u.trim(), type: it.t === 'video' ? 'video' : 'image' });
      } else if (Number.isInteger(it.i) && savedUploads[it.i]) {
        referencedUploads.add(it.i);
        resolvedMedia.push({ url: savedUploads[it.i].url, type: uploadIsVideo(it.i) ? 'video' : 'image' });
      }
    }
    // Filet de sécurité : un upload non listé dans mediaOrder est ajouté en
    // fin de galerie plutôt que perdu.
    savedUploads.forEach((s, k) => {
      if (!referencedUploads.has(k)) resolvedMedia.push({ url: s.url, type: uploadIsVideo(k) ? 'video' : 'image' });
    });
    // Dédoublonnage en gardant la 1re occurrence (respecte l'ordre choisi).
    const seenMediaUrls = new Set();
    const orderedMedia = resolvedMedia.filter((m) => {
      if (!m.url || seenMediaUrls.has(m.url)) return false;
      seenMediaUrls.add(m.url);
      return true;
    });

    // Image principale = 1re IMAGE (jamais une vidéo) ; le reste = galerie.
    const mainMediaIdx = orderedMedia.findIndex((m) => m.type !== 'video');
    let nextImageUrl = mainMediaIdx >= 0 ? orderedMedia[mainMediaIdx].url : '';
    if (!nextImageUrl && !removeMainImage) nextImageUrl = getTrimmedString(existing.imageUrl);
    const galleryMedia = orderedMedia.filter((_, i) => i !== mainMediaIdx);
    let galleryUrls = galleryMedia.map((m) => m.url);
    let galleryTypes = galleryMedia.map((m) => m.type);
    const keyPoints = hasKeyPoints ? parseLinesToArray(form.keyPoints) : null;
    const specs = hasSpecs ? parsePairsFromLines(form.specs) : null;
    if (hasSpecs && specs) {
      if (Object.prototype.hasOwnProperty.call(req.body, 'specType')) {
        upsertSpecPair(specs, 'type', 'Type', form.specType);
      }
      if (Object.prototype.hasOwnProperty.call(req.body, 'specProgrammation')) {
        upsertSpecPair(specs, 'programmation', 'Programmation', form.specProgrammation);
      }
    }
    const reconditioningSteps = parseStepsFromLines(form.reconditioningSteps);
    const compatibility = parseCompatibilityFromLines(form.compatibility);
    const faqs = parseFaqsFromLines(form.faqs);
    const relatedBlogPostIds = parseObjectIdListFromLines(form.relatedBlogPostIds);
    const compatibleReferences = parseLinesToArray(form.compatibleReferences);
    const accessories = parseLinesToArray(form.accessories).filter((v) => mongoose.Types.ObjectId.isValid(v));
    const inclusions = parseLinesToArray(form.inclusions);
    const exclusions = parseLinesToArray(form.exclusions);
    const warrantyMonths = Math.max(0, parseInt(form.warrantyMonths, 10) || 0);
    const warrantyText = form.warrantyText || '';

    const desiredSlug = slugify(form.slug);
    const stableSlug = desiredSlug
      || ((existing && typeof existing.slug === 'string' && existing.slug.trim()) ? existing.slug.trim() : '')
      || (slugify(form.name) || 'produit');

    if (desiredSlug && desiredSlug !== (existing && typeof existing.slug === 'string' ? existing.slug.trim() : '')) {
      const collision = await Product.findOne({ slug: desiredSlug, _id: { $ne: new mongoose.Types.ObjectId(productId) } })
        .select('_id')
        .lean();

      if (collision) {
        cleanupUploadedFiles(req);

        const shippingClasses = await ShippingClass.find({ isActive: true })
          .sort({ sortOrder: 1, name: 1 })
          .select('_id name isActive isDefault')
          .lean();

        return res.status(400).render('admin/product', {
          title: 'Admin - Produit',
          dbConnected,
          mode: 'edit',
          errorMessage: 'Ce slug est déjà utilisé par un autre produit. Merci de choisir un slug unique.',
          form: {
            ...form,
            imageUrl: existing.imageUrl || form.imageUrl,
          },
          categories: dbConnected
            ? await Category.find({ isActive: true })
                .sort({ sortOrder: 1, name: 1 })
                .select('_id name')
                .lean()
            : [],
          shippingClasses: shippingClasses.map((c) => ({
            id: String(c._id),
            name: c.name || '',
            isActive: c.isActive !== false,
            isDefault: c.isDefault === true,
          })),
          productOptionTemplates,
          compatIndex,
          productId,
        });
      }
    }

    // Suppression NON destructive : on ne retire du stockage QUE les médias
    // qui ne sont plus référencés (ni comme principale, ni dans la galerie),
    // ni par cette fiche ni par une autre.
    // Une image simplement promue/rétrogradée ou réordonnée est conservée.
    const keptUrlSet = new Set([nextImageUrl, ...galleryUrls].filter(Boolean));
    const previousUrls = [existing.imageUrl, ...(Array.isArray(existing.galleryUrls) ? existing.galleryUrls : [])].filter(Boolean);
    // Effacées APRÈS l'enregistrement réussi (plus bas) : si l'enregistrement échoue,
    // la fiche garde des photos qui existent encore.
    const photosRetirees = previousUrls.filter((url) => !keptUrlSet.has(url));

    const resolvedInfoBlockIds = await resolveInfoBlockIds(req.body.infoBlockIds);

    const indexOverride = Object.prototype.hasOwnProperty.call(req.body, 'seoIndexOverride')
      ? form.seoIndexOverride
      : seoIndexPolicy.normaliserOverride(existing.seo && existing.seo.indexOverride);

    const updated = await Product.findByIdAndUpdate(
      productId,
      {
        $set: {
          name: form.name,
          sku: form.sku,
          engineCode: form.engineCode,
          brand: form.brand,
          slug: stableSlug,
          /* Renommer une fiche depuis l'admin garde l'ancienne adresse servie
             en 301 (même principe que slugAliases sur les catégories). */
          slugHistory: anciensSlugsApres(
            existing.slugHistory,
            typeof existing.slug === 'string' ? existing.slug.trim() : '',
            stableSlug
          ),
          category: form.category || 'Autre',
          shippingClassId,
          shippingDelayText: form.shippingDelayText,
          compatibleReferences,
          accessories,
          priceCents,
          vatRecoverable: form.vatRecoverable === true,
          isPublished: form.isPublished === true,
          compareAtPriceCents,
          costCents,
          options: parsedOptions.ok ? parsedOptions.options : [],
          optionTemplateIds: extractProductOptionTemplateObjectIds(parsedOptions.ok ? parsedOptions.options : []),
          infoBlockIds: resolvedInfoBlockIds,
          consigne: {
            enabled: form.consigneEnabled === true && (Number.isFinite(consigneAmountCents) ? consigneAmountCents : 0) > 0,
            amountCents: Number.isFinite(consigneAmountCents) ? consigneAmountCents : 0,
            delayDays: consigneDelayDays,
            chargeUpfront: form.consigneChargeUpfront === true,
          },
          inStock,
          stockQty,
          imageUrl: nextImageUrl,
          badges: {
            topLeft: form.badgeTopLeft,
            condition: form.badgeCondition,
            cards: [form.badge1, form.badge2, form.badge3, form.badge4].map((s) => getTrimmedString(s)).filter(Boolean).slice(0, 4),
          },
          galleryUrls,
          galleryTypes,
          shortDescription: form.shortDescription,
          description: form.description,
          reconditioningSteps,
          compatibility,
          faqs,
          relatedBlogPostIds,
          media: {
            videoUrl: form.videoUrl,
          },
          seo: {
            metaTitle: form.metaTitle,
            metaDescription: form.metaDescription,
            /* Choix d'indexation (plan SEO A5.7) : `seo` est réécrit en bloc,
               on repose donc le choix — celui du formulaire, sinon celui déjà
               en base (une requête qui n'envoie pas le champ ne l'efface pas). */
            ...(indexOverride ? { indexOverride } : {}),
          },
        },
      },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    try {
      await effacerPhotosSansAutreFiche(photosRetirees, [productId]);
    } catch (errPhotos) {
      console.error('[produit] Nettoyage des photos retirées impossible :', errPhotos && errPhotos.message ? errPhotos.message : errPhotos);
    }

    const setPatch = {};
    if (hasKeyPoints) setPatch.keyPoints = keyPoints;
    if (hasSpecs) setPatch.specs = specs;
    if (Object.prototype.hasOwnProperty.call(req.body, 'inclusions')) setPatch.inclusions = inclusions;
    if (Object.prototype.hasOwnProperty.call(req.body, 'exclusions')) setPatch.exclusions = exclusions;
    if (Object.prototype.hasOwnProperty.call(req.body, 'warrantyMonths') || Object.prototype.hasOwnProperty.call(req.body, 'warrantyText')) {
      setPatch.warranty = { months: warrantyMonths, text: warrantyText };
    }
    if (hasSectionsInputs) {
      setPatch.sections = {
        showKeyPoints: form.showKeyPoints,
        showSpecs: form.showSpecs,
        showReconditioning: form.showReconditioning,
        showCompatibility: form.showCompatibility,
        showFaq: form.showFaq,
        showVideo: form.showVideo,
        showSupportBox: form.showSupportBox,
        showRelatedProducts: form.showRelatedProducts,
      };
    }

    if (hasTechnicalDocInputs(req)) {
      setPatch.technicalDocs = await applyTechnicalDocChanges(req, updated.technicalDocs || [], productId);
    }

    if (Object.keys(setPatch).length) {
      await Product.updateOne({ _id: productId }, { $set: setPatch });
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Produit enregistré.' });
    return res.redirect(`/admin/catalogue/${encodeURIComponent(String(updated._id))}`);
  } catch (err) {
    return next(err);
  }
}

async function postAdminDeleteProduct(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { productId } = req.params;

    const safeReturnTo = (() => {
      const value = req.body && typeof req.body.returnTo === 'string' ? req.body.returnTo : '';
      const trimmed = value.trim();
      if (!trimmed) return '/admin/catalogue';
      if (!trimmed.startsWith('/admin')) return '/admin/catalogue';
      if (trimmed.startsWith('//')) return '/admin/catalogue';
      return trimmed;
    })();

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const existing = await Product.findById(productId).select('_id imageUrl galleryUrls technicalDocs').lean();

    // D'abord la base, PUIS les fichiers : si la suppression échouait, la fiche
    // restait en ligne avec des photos déjà effacées.
    await Product.findByIdAndDelete(productId);

    if (existing) {
      const galleries = Array.isArray(existing.galleryUrls) ? existing.galleryUrls : [];
      try { await effacerPhotosSansAutreFiche([existing.imageUrl, ...galleries], [existing._id]); } catch (_) {}
      // Supprime aussi les documents techniques (bucket product_docs)
      for (const d of (Array.isArray(existing.technicalDocs) ? existing.technicalDocs : [])) {
        if (d && d.fileId) { try { await productDocStorage.deleteFile(d.fileId); } catch (_) {} }
      }
    }
    req.session.adminCatalogSuccess = 'Produit supprimé.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Produit supprimé.', data: { deletedIds: [productId] } });
    return res.redirect(safeReturnTo);
  } catch (err) {
    return next(err);
  }
}

/* Édition inline du prix d'achat HT depuis /admin/finance.
 * Accepte { cost: "89,00" } (string vide = effacer le coût).
 * Renvoie { ok, costCents, costFormatted } pour permettre au front
 * de recalculer la marge sans recharger la page. */
async function postAdminUpdateProductCostInline(req, res) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      return res.status(503).json({ ok: false, error: 'Base de données indisponible.' });
    }

    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ ok: false, error: 'Identifiant produit invalide.' });
    }

    const raw = typeof req.body.cost === 'string' ? req.body.cost.trim() : '';
    let costCents = null;
    if (raw) {
      costCents = parsePriceToCents(raw);
      if (costCents === null) {
        return res.status(400).json({ ok: false, error: 'Prix d\'achat invalide. Format attendu : 89,00' });
      }
    }

    const updated = await Product.findByIdAndUpdate(
      productId,
      { $set: { costCents } },
      { new: true }
    ).select('_id costCents').lean();

    if (!updated) {
      return res.status(404).json({ ok: false, error: 'Produit introuvable.' });
    }

    return res.json({
      ok: true,
      costCents: updated.costCents,
      costFormatted: updated.costCents != null ? formatPriceForInput(updated.costCents) : '',
    });
  } catch (err) {
    console.error('[admin] postAdminUpdateProductCostInline failed:', err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur lors de la mise à jour.' });
  }
}

async function postAdminDuplicateProduct(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { productId } = req.params;

    if (!dbConnected) {
      req.session.adminCatalogError = 'La base de données n’est pas disponible. Réessayez dans quelques instants.';
      return res.redirect('/admin/catalogue');
    }

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    const source = await Product.findById(productId).lean();
    if (!source) {
      req.session.adminCatalogError = 'Produit source introuvable.';
      return res.redirect('/admin/catalogue');
    }

    const baseName = (source.name || 'Produit').trim();
    const newName = `${baseName} (copie)`;

    const baseSlug = slugify(source.slug || newName) || 'produit';
    const slugRoot = baseSlug.replace(/-copie(-\d+)?$/, '');
    let candidateSlug = `${slugRoot}-copie`;
    let attempt = 2;
    /* eslint-disable no-await-in-loop */
    while (await Product.findOne({ slug: candidateSlug }).select('_id').lean()) {
      candidateSlug = `${slugRoot}-copie-${attempt}`;
      attempt += 1;
      if (attempt > 50) {
        candidateSlug = `${slugRoot}-copie-${Date.now()}`;
        break;
      }
    }
    /* eslint-enable no-await-in-loop */

    const newSku = source.sku ? `${source.sku}-COPIE` : '';

    const clone = { ...source };
    delete clone._id;
    delete clone.createdAt;
    delete clone.updatedAt;
    delete clone.__v;
    delete clone.aiDraft;

    // Strip subdoc _ids so Mongoose génère des nouveaux (sinon collisions avec la source)
    const stripIds = (arr) => Array.isArray(arr) ? arr.map((it) => { const { _id, ...rest } = it || {}; return rest; }) : arr;
    clone.specs = stripIds(clone.specs);
    clone.compatibility = stripIds(clone.compatibility);
    clone.faqs = stripIds(clone.faqs);
    clone.reconditioningSteps = stripIds(clone.reconditioningSteps);
    clone.options = Array.isArray(clone.options)
      ? clone.options.map((opt) => {
          const { _id, choices, ...rest } = opt || {};
          return { ...rest, choices: stripIds(choices) };
        })
      : clone.options;

    clone.name = newName;
    clone.slug = candidateSlug;
    clone.sku = newSku;
    clone.isPublished = false; // brouillon par défaut, l'admin publiera quand prêt

    const created = await Product.create(clone);

    req.session.adminCatalogSuccess = `Produit dupliqué : « ${newName} » (slug ${candidateSlug}). Le doublon est masqué du sitemap tant qu'il n'est pas publié.`;
    if (wantsJsonResponse(req)) {
      return res.json({ ok: true, message: 'Produit dupliqué.', data: { id: String(created._id), slug: candidateSlug } });
    }
    return res.redirect(`/admin/catalogue/${created._id}`);
  } catch (err) {
    return next(err);
  }
}

async function getAdminClientsPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const q = getTrimmedString(req.query.q);
    const type = getTrimmedString(req.query.type);
    const period = getTrimmedString(req.query.period);
    const clientSortFieldRaw = getTrimmedString(req.query.sort);
    const clientSortOrderRaw = getTrimmedString(req.query.order);
    const allowedClientSortFields = new Set(['name', 'type', 'created']);
    const activeClientSortField = allowedClientSortFields.has(clientSortFieldRaw) ? clientSortFieldRaw : 'created';
    const activeClientSortDir = clientSortOrderRaw === 'asc' ? 1 : -1;
    const clientSortFieldMap = { name: 'firstName', type: 'accountType', created: 'createdAt' };
    const mongoClientSort = { [clientSortFieldMap[activeClientSortField]]: activeClientSortDir };

    const perPage = 20;
    const rawPage = typeof req.query.page !== 'undefined' ? String(req.query.page) : '';
    const page = Math.max(1, Number.parseInt(rawPage, 10) || 1);

    if (!dbConnected) {
      return res.render('admin/clients', {
        title: 'Admin - Clients',
        dbConnected,
        clients: [],
        filters: { q, type, period },
        pagination: {
          page: 1,
          perPage,
          totalItems: 0,
          totalPages: 1,
          from: 0,
          to: 0,
          hasPrev: false,
          hasNext: false,
          prevPage: 1,
          nextPage: 1,
        },
      });
    }

    const userQuery = {};

    if (type === 'pro' || type === 'particulier') {
      userQuery.accountType = type;
    }

    if (period) {
      const today = new Date();
      const start = new Date(today);
      if (period === '7d') start.setDate(start.getDate() - 7);
      if (period === '30d') start.setDate(start.getDate() - 30);
      if (period === '90d') start.setDate(start.getDate() - 90);
      if (period === '365d') start.setDate(start.getDate() - 365);

      if (['7d', '30d', '90d', '365d'].includes(period)) {
        userQuery.createdAt = { $gte: start };
      }
    }

    if (q) {
      const rx = new RegExp(escapeRegExp(q), 'i');
      userQuery.$or = [{ email: rx }, { firstName: rx }, { lastName: rx }, { companyName: rx }];
    }

    const totalItems = await User.countDocuments(userQuery);
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const currentPage = Math.min(page, totalPages);
    const skip = (currentPage - 1) * perPage;

    const users = await User.find(userQuery)
      .sort(mongoClientSort)
      .skip(skip)
      .limit(perPage)
      .select('_id firstName lastName email accountType companyName createdAt')
      .lean();

    // Aggregate note counts per client
    const clientOids = users.map((u) => u._id).filter(Boolean);
    let clientNoteMap = new Map();
    if (clientOids.length) {
      try {
        const clientNoteAgg = await InternalNote.aggregate([
          { $match: { entityType: 'client', entityId: { $in: clientOids } } },
          { $sort: { createdAt: -1 } },
          {
            $group: {
              _id: '$entityId',
              count: { $sum: 1 },
              hasImportant: { $max: { $cond: ['$isImportant', true, false] } },
              lastContent: { $first: '$content' },
              lastAuthor: { $first: '$authorName' },
              lastDate: { $first: '$createdAt' },
            },
          },
        ]);
        for (const n of clientNoteAgg) {
          clientNoteMap.set(String(n._id), n);
        }
      } catch (_) { /* ignore */ }
    }

    // Aggregate overdue returns per user (exchange only, NOT exchange_cloning)
    let overdueReturnMap = new Map();
    const clientUserOids = users.map((u) => u._id).filter(Boolean);
    if (clientUserOids.length) {
      try {
        const overdueAgg = await Order.aggregate([
          { $match: { userId: { $in: clientUserOids }, orderType: 'exchange', returnStatus: 'overdue', status: { $nin: ['cancelled', 'refunded', 'draft'] }, archived: { $ne: true }, deletedAt: null, ...require('../services/retourConsigne').SAUF_CONSIGNE_TOUTE_RECUE } },
          { $group: { _id: '$userId', count: { $sum: 1 }, oldestDue: { $min: '$returnDates.returnDueDate' } } },
        ]);
        for (const r of overdueAgg) {
          const daysOverdue = r.oldestDue ? Math.ceil((Date.now() - new Date(r.oldestDue).getTime()) / (24 * 60 * 60 * 1000)) : 0;
          overdueReturnMap.set(String(r._id), { count: r.count, daysOverdue });
        }
      } catch (_) { /* ignore */ }
    }

    const viewClients = users.map((u) => {
      const cNote = clientNoteMap.get(String(u._id));
      const overdueReturn = overdueReturnMap.get(String(u._id));
      return {
        id: String(u._id),
        name: u.accountType === 'pro' ? u.companyName || `${u.firstName} ${u.lastName}` : `${u.firstName} ${u.lastName}`,
        email: u.email,
        accountType: u.accountType,
        createdAt: formatDateTimeFR(u.createdAt),
        notesCount: cNote ? cNote.count : 0,
        hasImportantNote: cNote ? !!cNote.hasImportant : false,
        lastNotePreview: cNote && cNote.lastContent ? cNote.lastContent.substring(0, 100) : '',
        lastNoteAuthor: cNote ? cNote.lastAuthor || '' : '',
        lastNoteDate: cNote && cNote.lastDate ? formatDateTimeFR(cNote.lastDate) : '',
        overdueReturnCount: overdueReturn ? overdueReturn.count : 0,
        overdueReturnDays: overdueReturn ? overdueReturn.daysOverdue : 0,
      };
    });

    const pagination = {
      page: currentPage,
      perPage,
      totalItems,
      totalPages,
      from: totalItems ? skip + 1 : 0,
      to: totalItems ? skip + users.length : 0,
      hasPrev: currentPage > 1,
      hasNext: currentPage < totalPages,
      prevPage: Math.max(1, currentPage - 1),
      nextPage: Math.min(totalPages, currentPage + 1),
    };

    return res.render('admin/clients', {
      title: 'Admin - Clients',
      dbConnected,
      clients: viewClients,
      filters: { q, type, period, sort: activeClientSortField, order: activeClientSortDir === 1 ? 'asc' : 'desc' },
      pagination,
    });
  } catch (err) {
    return next(err);
  }
}

async function getAdminClientDetailPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { userId } = req.params;

    const perPage = 10;
    const rawPage = typeof req.query.page !== 'undefined' ? String(req.query.page) : '';
    const page = Math.max(1, Number.parseInt(rawPage, 10) || 1);

    const rawOrderQ = typeof req.query.q !== 'undefined' ? String(req.query.q) : '';
    const orderQ = rawOrderQ.trim();
    const rawStatus = typeof req.query.status !== 'undefined' ? String(req.query.status) : '';
    const orderStatus = rawStatus.trim();
    const rawPeriod = typeof req.query.period !== 'undefined' ? String(req.query.period) : '';
    const orderPeriod = rawPeriod.trim();

    const errorMessage = req.session.adminClientError || null;
    delete req.session.adminClientError;

    if (!dbConnected) {
      return res.status(503).render('admin/client', {
        title: 'Admin - Client',
        dbConnected,
        errorMessage: errorMessage || "La base de données n'est pas disponible.",
        customer: null,
        orders: [],
      });
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const user = await User.findById(userId)
      .select('_id firstName lastName email accountType companyName siret discountPercent addresses createdAt')
      .lean();

    if (!user) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const baseOrderQuery = { userId: user._id, archived: { $ne: true }, deletedAt: null };
    const ordersCountAll = await Order.countDocuments(baseOrderQuery);

    const filteredOrderQuery = { ...baseOrderQuery };

    if (['pending_payment', 'paid', 'processing', 'label_created', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded'].includes(orderStatus)) {
      filteredOrderQuery.status = orderStatus;
    }

    if (['7d', '30d', '90d', '365d'].includes(orderPeriod)) {
      const today = new Date();
      const start = new Date(today);
      if (orderPeriod === '7d') start.setDate(start.getDate() - 7);
      if (orderPeriod === '30d') start.setDate(start.getDate() - 30);
      if (orderPeriod === '90d') start.setDate(start.getDate() - 90);
      if (orderPeriod === '365d') start.setDate(start.getDate() - 365);
      filteredOrderQuery.createdAt = { $gte: start };
    }

    if (orderQ) {
      const rx = new RegExp(escapeRegExp(orderQ), 'i');
      filteredOrderQuery.$or = [{ number: rx }, { 'items.name': rx }, { 'items.sku': rx }];
    }

    const ordersCount = await Order.countDocuments(filteredOrderQuery);
    const totalPages = Math.max(1, Math.ceil(ordersCount / perPage));
    const currentPage = Math.min(page, totalPages);
    const skip = (currentPage - 1) * perPage;

    const orders = await Order.find(filteredOrderQuery)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(perPage)
      .select('_id number createdAt totalCents status items.quantity')
      .lean();

    const latestOrder = await Order.findOne(baseOrderQuery)
      .sort({ createdAt: -1 })
      .select('createdAt')
      .lean();

    const viewOrders = orders.map((o) => {
      const formatted = formatDateTimeFR(o.createdAt);
      const parts = String(formatted).split(' • ');

      return {
      id: String(o._id),
      number: o.number,
      numberDisplay: o.number ? `#${o.number}` : '—',
      date: parts[0] || formatted,
      time: parts[1] || '',
      total: formatEuro(o.totalCents),
      statusBadge: getOrderStatusBadge(o.status),
      itemCount: Array.isArray(o.items)
        ? o.items.reduce((sum, it) => {
            if (!it || !Number.isFinite(it.quantity)) return sum;
            return sum + it.quantity;
          }, 0)
        : 0,
      };
    });

    function formatRelativeFR(value) {
      if (!value) return '—';
      const d = new Date(value);
      const ts = d.getTime();
      if (Number.isNaN(ts)) return '—';

      const diffMs = Date.now() - ts;
      if (diffMs < 0) return '—';

      const diffDays = Math.floor(diffMs / (24 * 60 * 60 * 1000));
      if (diffDays >= 2) return `il y a ${diffDays} jours`;
      if (diffDays === 1) return 'il y a 1 jour';

      const diffHours = Math.floor(diffMs / (60 * 60 * 1000));
      if (diffHours >= 2) return `il y a ${diffHours} heures`;
      if (diffHours === 1) return 'il y a 1 heure';

      const diffMinutes = Math.floor(diffMs / (60 * 1000));
      if (diffMinutes >= 2) return `il y a ${diffMinutes} minutes`;
      if (diffMinutes === 1) return 'il y a 1 minute';
      return "à l'instant";
    }

    const name = user.accountType === 'pro'
      ? user.companyName || `${user.firstName} ${user.lastName}`
      : `${user.firstName} ${user.lastName}`;

    const addresses = Array.isArray(user.addresses) ? user.addresses : [];
    const defaultAddress = addresses.find((a) => a && a.isDefault) || addresses[0] || null;

    const phone = defaultAddress && defaultAddress.phone ? String(defaultAddress.phone) : '';
    const city = defaultAddress && defaultAddress.city ? String(defaultAddress.city) : '';
    const country = defaultAddress && defaultAddress.country ? String(defaultAddress.country) : '';
    const location = city && country ? `${country}, ${city}` : city || country || '';

    const pagination = {
      page: currentPage,
      perPage,
      totalItems: ordersCount,
      totalPages,
      from: ordersCount ? skip + 1 : 0,
      to: ordersCount ? skip + orders.length : 0,
      hasPrev: currentPage > 1,
      hasNext: currentPage < totalPages,
      prevPage: Math.max(1, currentPage - 1),
      nextPage: Math.min(totalPages, currentPage + 1),
    };

    const orderFilters = {
      q: orderQ,
      status: ['pending_payment', 'paid', 'processing', 'label_created', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded'].includes(orderStatus) ? orderStatus : '',
      period: ['7d', '30d', '90d', '365d'].includes(orderPeriod) ? orderPeriod : '',
    };

    return res.render('admin/client', {
      title: `Admin - ${name}`,
      dbConnected,
      errorMessage,
      customer: {
        id: String(user._id),
        name,
        email: user.email,
        accountType: user.accountType,
        companyName: user.companyName || '',
        siret: user.siret || '',
        discountPercent: Number(user.discountPercent) || 0,
        createdAt: formatDateTimeFR(user.createdAt),
        phone,
        location,
        ordersCount: ordersCountAll,
        lastOrderRelative: latestOrder && latestOrder.createdAt ? formatRelativeFR(latestOrder.createdAt) : '—',
      },
      orders: viewOrders,
      pagination,
      orderFilters,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminUpdateClientDiscount(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { userId } = req.params;

    if (!dbConnected) {
      req.session.adminClientError = "La base de données n'est pas disponible.";
      return res.redirect(`/admin/clients/${encodeURIComponent(String(userId || ''))}`);
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const user = await User.findById(userId).select('_id').lean();
    if (!user) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const discountPercent = parsePercentAllowZero(getTrimmedString(req.body.discountPercent));
    if (discountPercent === null) {
      req.session.adminClientError = 'Remise invalide (entre 0 et 100).';
      return res.redirect(`/admin/clients/${encodeURIComponent(String(userId))}`);
    }

    await User.findByIdAndUpdate(userId, {
      $set: {
        discountPercent,
      },
    });

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Remise client mise à jour.' });
    return res.redirect(`/admin/clients/${encodeURIComponent(String(userId))}`);
  } catch (err) {
    return next(err);
  }
}

async function getAdminPromoCodesPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    if (!dbConnected) {
      return res.render('admin/promo-codes', {
        title: 'Admin - Codes promo',
        dbConnected,
        errorMessage: null,
        promoCodes: [],
      });
    }

    const errorMessage = req.session.adminPromoCodeError || null;
    delete req.session.adminPromoCodeError;

    const promoDocs = await PromoCode.find({})
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();

    const promoIds = promoDocs
      .map((p) => (p && p._id ? p._id : null))
      .filter(Boolean);

    const usageAgg = promoIds.length
      ? await PromoRedemption.aggregate([
          { $match: { promoCodeId: { $in: promoIds }, state: 'redeemed' } },
          { $group: { _id: '$promoCodeId', count: { $sum: 1 } } },
        ])
      : [];

    const usedCountById = new Map(
      usageAgg.map((row) => [String(row._id), Number(row.count) || 0])
    );

    const promoCodes = promoDocs.map((p) => {
      const usedCount = usedCountById.get(String(p._id)) || 0;
      return {
        id: String(p._id),
        code: p.code,
        label: p.label || '',
        isActive: p.isActive !== false,
        discountType: p.discountType === 'fixed' ? 'fixed' : 'percent',
        discountPercent: Number(p.discountPercent) || 0,
        discountAmountCents: Number(p.discountAmountCents) || 0,
        minSubtotalCents: Number(p.minSubtotalCents) || 0,
        startsAt: p.startsAt ? formatDateTimeLocal(p.startsAt) : '',
        endsAt: p.endsAt ? formatDateTimeLocal(p.endsAt) : '',
        maxTotalUses: Number.isFinite(p.maxTotalUses) ? p.maxTotalUses : null,
        maxUsesPerUser: Number.isFinite(p.maxUsesPerUser) ? p.maxUsesPerUser : null,
        createdAt: formatDateTimeFR(p.createdAt),
        usedCount,
      };
    });

    return res.render('admin/promo-codes', {
      title: 'Admin - Codes promo',
      dbConnected,
      errorMessage,
      promoCodes,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCreatePromoCode(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminPromoCodeError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/codes-promo');
    }

    const codeRaw = getTrimmedString(req.body.code);
    const code = normalizePromoCode(codeRaw);
    const label = getTrimmedString(req.body.label);
    const isActive = req.body.isActive === 'on' || req.body.isActive === 'true';

    const discountType = req.body.discountType === 'fixed' ? 'fixed' : 'percent';
    const discountPercent = parsePercent(getTrimmedString(req.body.discountPercent));
    const discountAmountCents = req.body.discountAmount
      ? parsePriceToCents(getTrimmedString(req.body.discountAmount))
      : 0;

    const minSubtotalCents = req.body.minSubtotal
      ? parsePriceToCents(getTrimmedString(req.body.minSubtotal))
      : 0;

    const startsAt = parseDateTimeLocal(getTrimmedString(req.body.startsAt));
    const endsAt = parseDateTimeLocal(getTrimmedString(req.body.endsAt));

    const maxTotalUses = parseOptionalInt(getTrimmedString(req.body.maxTotalUses));
    const maxUsesPerUser = parseOptionalInt(getTrimmedString(req.body.maxUsesPerUser));

    if (!code || !isValidPromoCode(code)) {
      req.session.adminPromoCodeError = 'Code invalide (3 à 30 caractères, lettres/chiffres, - ou _).';
      return res.redirect('/admin/codes-promo');
    }

    if (discountType === 'percent') {
      if (discountPercent === null) {
        req.session.adminPromoCodeError = 'Pourcentage invalide.';
        return res.redirect('/admin/codes-promo');
      }
    } else {
      if (discountAmountCents === null || discountAmountCents <= 0) {
        req.session.adminPromoCodeError = 'Montant de remise invalide.';
        return res.redirect('/admin/codes-promo');
      }
    }

    if (minSubtotalCents === null || minSubtotalCents < 0) {
      req.session.adminPromoCodeError = 'Minimum commande invalide.';
      return res.redirect('/admin/codes-promo');
    }

    if (startsAt && endsAt && endsAt.getTime() < startsAt.getTime()) {
      req.session.adminPromoCodeError = 'La date de fin doit être après la date de début.';
      return res.redirect('/admin/codes-promo');
    }

    await PromoCode.create({
      code,
      label,
      isActive,
      discountType,
      discountPercent: discountType === 'percent' ? discountPercent : 0,
      discountAmountCents: discountType === 'fixed' ? discountAmountCents : 0,
      minSubtotalCents,
      startsAt,
      endsAt,
      maxTotalUses,
      maxUsesPerUser,
    });

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Code promo créé.' });
    return res.redirect('/admin/codes-promo');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminPromoCodeError = 'Ce code promo existe déjà.';
      return res.redirect('/admin/codes-promo');
    }
    return next(err);
  }
}

async function postAdminUpdatePromoCode(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { promoId } = req.params;

    if (!dbConnected) {
      req.session.adminPromoCodeError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/codes-promo');
    }

    if (!mongoose.Types.ObjectId.isValid(promoId)) {
      req.session.adminPromoCodeError = 'Code promo introuvable.';
      return res.redirect('/admin/codes-promo');
    }

    const existing = await PromoCode.findById(promoId).select('_id').lean();
    if (!existing) {
      req.session.adminPromoCodeError = 'Code promo introuvable.';
      return res.redirect('/admin/codes-promo');
    }

    const codeRaw = getTrimmedString(req.body.code);
    const code = normalizePromoCode(codeRaw);
    const label = getTrimmedString(req.body.label);
    const isActive = req.body.isActive === 'on' || req.body.isActive === 'true';

    const discountType = req.body.discountType === 'fixed' ? 'fixed' : 'percent';
    const discountPercent = parsePercent(getTrimmedString(req.body.discountPercent));
    const discountAmountCents = req.body.discountAmount
      ? parsePriceToCents(getTrimmedString(req.body.discountAmount))
      : 0;

    const minSubtotalCents = req.body.minSubtotal
      ? parsePriceToCents(getTrimmedString(req.body.minSubtotal))
      : 0;

    const startsAt = parseDateTimeLocal(getTrimmedString(req.body.startsAt));
    const endsAt = parseDateTimeLocal(getTrimmedString(req.body.endsAt));

    const maxTotalUses = parseOptionalInt(getTrimmedString(req.body.maxTotalUses));
    const maxUsesPerUser = parseOptionalInt(getTrimmedString(req.body.maxUsesPerUser));

    if (!code || !isValidPromoCode(code)) {
      req.session.adminPromoCodeError = 'Code invalide (3 à 30 caractères, lettres/chiffres, - ou _).';
      return res.redirect('/admin/codes-promo');
    }

    if (discountType === 'percent') {
      if (discountPercent === null) {
        req.session.adminPromoCodeError = 'Pourcentage invalide.';
        return res.redirect('/admin/codes-promo');
      }
    } else {
      if (discountAmountCents === null || discountAmountCents <= 0) {
        req.session.adminPromoCodeError = 'Montant de remise invalide.';
        return res.redirect('/admin/codes-promo');
      }
    }

    if (minSubtotalCents === null || minSubtotalCents < 0) {
      req.session.adminPromoCodeError = 'Minimum commande invalide.';
      return res.redirect('/admin/codes-promo');
    }

    if (startsAt && endsAt && endsAt.getTime() < startsAt.getTime()) {
      req.session.adminPromoCodeError = 'La date de fin doit être après la date de début.';
      return res.redirect('/admin/codes-promo');
    }

    await PromoCode.findByIdAndUpdate(promoId, {
      $set: {
        code,
        label,
        isActive,
        discountType,
        discountPercent: discountType === 'percent' ? discountPercent : 0,
        discountAmountCents: discountType === 'fixed' ? discountAmountCents : 0,
        minSubtotalCents,
        startsAt,
        endsAt,
        maxTotalUses,
        maxUsesPerUser,
      },
    });

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Code promo mis à jour.' });
    return res.redirect('/admin/codes-promo');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminPromoCodeError = 'Ce code promo existe déjà.';
      return res.redirect('/admin/codes-promo');
    }
    return next(err);
  }
}

async function postAdminDeletePromoCode(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { promoId } = req.params;

    if (!dbConnected) {
      req.session.adminPromoCodeError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/codes-promo');
    }

    if (!mongoose.Types.ObjectId.isValid(promoId)) {
      req.session.adminPromoCodeError = 'Code promo introuvable.';
      return res.redirect('/admin/codes-promo');
    }

    const existing = await PromoCode.findById(promoId).select('_id').lean();
    if (!existing) {
      req.session.adminPromoCodeError = 'Code promo introuvable.';
      return res.redirect('/admin/codes-promo');
    }

    await PromoRedemption.deleteMany({ promoCodeId: existing._id });
    await PromoCode.findByIdAndDelete(existing._id);

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Code promo supprimé.', data: { deletedIds: [promoId] } });
    return res.redirect('/admin/codes-promo');
  } catch (err) {
    return next(err);
  }
}

async function getAdminReturnsPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
    const period = typeof req.query.period === 'string' ? req.query.period.trim() : '';

    if (!dbConnected) {
      return res.render('admin/returns', {
        title: 'Admin - Consignes & retours',
        dbConnected,
        returns: [],
        filters: { q, status, type, period },
      });
    }

    const query = {};

    const allowedStatus = new Set(getReturnStatusOptions().map((o) => o.key));
    if (status && allowedStatus.has(status)) {
      query.status = status;
    }

    if (type === 'pro' || type === 'particulier') {
      query.accountType = type;
    }

    if (period) {
      const today = new Date();
      const start = new Date(today);
      if (period === '7d') start.setDate(start.getDate() - 7);
      if (period === '30d') start.setDate(start.getDate() - 30);
      if (period === '90d') start.setDate(start.getDate() - 90);
      if (period === '365d') start.setDate(start.getDate() - 365);

      if (['7d', '30d', '90d', '365d'].includes(period)) {
        query.createdAt = { $gte: start };
      }
    }

    if (q) {
      const rx = new RegExp(escapeRegExp(q), 'i');
      const userMatches = await User.find({
        $or: [{ email: rx }, { firstName: rx }, { lastName: rx }, { companyName: rx }],
      })
        .select('_id')
        .limit(50)
        .lean();

      const userIds = userMatches
        .map((u) => (u && u._id ? u._id : null))
        .filter(Boolean);

      const or = [{ number: rx }, { orderNumber: rx }];
      if (userIds.length) {
        or.push({ userId: { $in: userIds } });
      }

      query.$or = or;
    }

    const returns = await ReturnRequest.find(query)
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    const userIds = returns
      .map((r) => (r && r.userId ? String(r.userId) : null))
      .filter(Boolean)
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    const users = await User.find({ _id: { $in: userIds } })
      .select('_id accountType firstName lastName email companyName')
      .lean();

    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const viewReturns = returns.map((r) => {
      const u = r.userId ? userMap.get(String(r.userId)) : null;
      const customer = u
        ? u.accountType === 'pro'
          ? u.companyName || `${u.firstName} ${u.lastName}`
          : `${u.firstName} ${u.lastName}`
        : r.accountType === 'pro'
          ? 'Client Pro'
          : 'Client';

      return {
        id: String(r._id),
        number: r.number,
        orderNumber: r.orderNumber,
        date: formatDateTimeFR(r.createdAt),
        customer,
        customerEmail: u && u.email ? u.email : '',
        accountType: r.accountType,
        statusBadge: getReturnStatusBadge(r.status),
      };
    });

    return res.render('admin/returns', {
      title: 'Admin - Consignes & retours',
      dbConnected,
      returns: viewReturns,
      filters: { q, status, type, period },
    });
  } catch (err) {
    return next(err);
  }
}

async function getAdminReturnDetailPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { returnId } = req.params;

    if (!dbConnected) {
      return res.status(503).render('admin/return', {
        title: 'Admin - Retour',
        dbConnected,
        errorMessage: "La base de données n'est pas disponible.",
        successMessage: null,
        returnRequest: null,
        statusOptions: getReturnStatusOptions(),
      });
    }

    if (!mongoose.Types.ObjectId.isValid(returnId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const rr = await ReturnRequest.findById(returnId).lean();
    if (!rr) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const user = rr.userId
      ? await User.findById(rr.userId)
          .select('_id accountType firstName lastName email companyName')
          .lean()
      : null;

    const customer = user
      ? user.accountType === 'pro'
        ? user.companyName || `${user.firstName} ${user.lastName}`
        : `${user.firstName} ${user.lastName}`
      : rr.accountType === 'pro'
        ? 'Client Pro'
        : 'Client';

    const viewReturn = {
      id: String(rr._id),
      number: rr.number,
      createdAt: formatDateTimeFR(rr.createdAt),
      accountType: rr.accountType,
      customer,
      customerEmail: user && user.email ? user.email : '',
      orderId: rr.orderId ? String(rr.orderId) : '',
      orderNumber: rr.orderNumber || '',
      reason: rr.reason || '',
      message: rr.message || '',
      adminNote: rr.adminNote || '',
      statusKey: rr.status,
      statusBadge: getReturnStatusBadge(rr.status),
      statusHistory: Array.isArray(rr.statusHistory)
        ? rr.statusHistory
            .slice()
            .sort((a, b) => new Date(b.changedAt).getTime() - new Date(a.changedAt).getTime())
            .map((h) => ({
              statusKey: h.status,
              statusBadge: getReturnStatusBadge(h.status),
              changedAt: formatDateTimeFR(h.changedAt),
              changedBy: h.changedBy || '—',
            }))
        : [],
    };

    return res.render('admin/return', {
      title: `Admin - ${rr.number}`,
      dbConnected,
      errorMessage: null,
      successMessage: null,
      returnRequest: viewReturn,
      statusOptions: getReturnStatusOptions(),
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminUpdateReturnStatus(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { returnId } = req.params;
    const status = typeof req.body.status === 'string' ? req.body.status : '';

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(returnId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const allowed = new Set(getReturnStatusOptions().map((o) => o.key));
    if (!allowed.has(status)) {
      return res.redirect(`/admin/retours/${encodeURIComponent(returnId)}`);
    }

    const existing = await ReturnRequest.findById(returnId)
      .select('_id status')
      .lean();

    if (!existing) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    if (existing.status !== status) {
      const changedBy = req.session && req.session.admin && req.session.admin.email
        ? String(req.session.admin.email)
        : 'admin';

      await ReturnRequest.findByIdAndUpdate(returnId, {
        $set: { status },
        $push: {
          statusHistory: {
            status,
            changedAt: new Date(),
            changedBy,
          },
        },
      });
    }

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Statut du retour mis à jour.', data: { id: returnId, status } });
    return res.redirect(`/admin/retours/${encodeURIComponent(returnId)}`);
  } catch (err) {
    return next(err);
  }
}

async function postAdminUpdateReturnNote(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const { returnId } = req.params;
    const adminNote = typeof req.body.adminNote === 'string' ? req.body.adminNote.trim() : '';

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(returnId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    await ReturnRequest.findByIdAndUpdate(returnId, {
      $set: { adminNote },
    });

    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Note de retour mise à jour.' });
    return res.redirect(`/admin/retours/${encodeURIComponent(returnId)}`);
  } catch (err) {
    return next(err);
  }
}

async function getAdminSettingsPage(req, res, next) {
  try {
    const creds = getAdminCredentials();
    const dbConnected = mongoose.connection.readyState === 1;
    const teamSuccessMessage = req.session.adminTeamSuccess || null;
    const teamErrorMessage = req.session.adminTeamError || null;
    const passwordSuccessMessage = req.session.adminPasswordSuccess || null;
    const passwordErrorMessage = req.session.adminPasswordError || null;

    delete req.session.adminTeamSuccess;
    delete req.session.adminTeamError;
    delete req.session.adminPasswordSuccess;
    delete req.session.adminPasswordError;

    let backofficeUsers = [];
    if (dbConnected) {
      await ensureAdminUserStoreReady();
      const users = await adminUsers.listAdminUsers();
      backofficeUsers = users.map((user) => ({
        ...user,
        roleLabel: getAdminRoleLabel(user.role),
        createdAtLabel: formatDateTimeFR(user.createdAt),
        updatedAtLabel: formatDateTimeFR(user.updatedAt),
        lastLoginAtLabel: user.lastLoginAt ? formatDateTimeFR(user.lastLoginAt) : 'Jamais',
        canToggle: user.role !== 'owner',
      }));
    }

    return res.render('admin/settings', {
      title: 'Admin - Paramètres',
      dbConnected,
      isDevFallback: !dbConnected && creds.isDevFallback,
      canManageAdminUsers: canManageAdminUsers(req),
      currentAdminSession: getCurrentAdminSession(req),
      teamSuccessMessage,
      teamErrorMessage,
      passwordSuccessMessage,
      passwordErrorMessage,
      backofficeUsers,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCreateBackofficeUser(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminTeamError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres');
    }

    if (!canManageAdminUsers(req)) {
      req.session.adminTeamError = 'Seul le compte principal peut gérer les membres du back-office.';
      return res.redirect('/admin/parametres');
    }

    const firstName = getTrimmedString(req.body && req.body.firstName);
    const lastName = getTrimmedString(req.body && req.body.lastName);
    const email = normalizeEmail(req.body && req.body.email);
    const password = normalizeEnvString(req.body && req.body.password);
    const passwordConfirm = normalizeEnvString(req.body && req.body.passwordConfirm);

    if (!firstName || !lastName || !email) {
      req.session.adminTeamError = 'Merci de renseigner le prénom, le nom et l’email.';
      return res.redirect('/admin/parametres');
    }

    if (!password || password.length < 8) {
      req.session.adminTeamError = 'Le mot de passe du nouvel utilisateur doit faire au moins 8 caractères.';
      return res.redirect('/admin/parametres');
    }

    if (password !== passwordConfirm) {
      req.session.adminTeamError = 'Les deux mots de passe du nouvel utilisateur ne correspondent pas.';
      return res.redirect('/admin/parametres');
    }

    const createdBy = getCurrentAdminSession(req);
    const role = getTrimmedString(req.body && req.body.role) === 'comptable' ? 'comptable' : 'employe';
    await adminUsers.createStaffAdminUser({
      firstName,
      lastName,
      email,
      password,
      role,
      createdByAdminUserId: createdBy && createdBy.adminUserId ? createdBy.adminUserId : null,
    });

    req.session.adminTeamSuccess = role === 'comptable' ? 'Compte comptable créé.' : 'Compte back-office créé.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Compte back-office créé.' });
    return res.redirect('/admin/parametres');
  } catch (err) {
    if (err && err.code === 11000) {
      req.session.adminTeamError = 'Un compte back-office existe déjà avec cet email.';
      return res.redirect('/admin/parametres');
    }
    return next(err);
  }
}

async function postAdminToggleBackofficeUser(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminTeamError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres');
    }

    if (!canManageAdminUsers(req)) {
      req.session.adminTeamError = 'Seul le compte principal peut gérer les membres du back-office.';
      return res.redirect('/admin/parametres');
    }

    const { adminUserId } = req.params;
    const shouldEnable = getTrimmedString(req.body && req.body.isActive) === 'true';
    const result = await adminUsers.toggleAdminUserActive({ adminUserId, isActive: shouldEnable });

    if (!result || !result.ok) {
      req.session.adminTeamError = result && result.reason === 'owner_locked'
        ? 'Le compte administrateur principal ne peut pas être désactivé.'
        : 'Impossible de modifier ce compte back-office.';
      return res.redirect('/admin/parametres');
    }

    req.session.adminTeamSuccess = shouldEnable
      ? 'Compte back-office réactivé.'
      : 'Compte back-office désactivé.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Statut modifié.', data: { id: adminUserId, isActive: shouldEnable } });
    return res.redirect('/admin/parametres');
  } catch (err) {
    return next(err);
  }
}

async function postAdminUpdateBackofficeUserName(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminTeamError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres');
    }

    if (!canManageAdminUsers(req)) {
      req.session.adminTeamError = 'Seul le compte principal peut gérer les membres du back-office.';
      return res.redirect('/admin/parametres');
    }

    const { adminUserId } = req.params;
    const firstName = getTrimmedString(req.body && req.body.firstName);
    const lastName = getTrimmedString(req.body && req.body.lastName);

    if (!firstName || !lastName) {
      req.session.adminTeamError = 'Le prénom et le nom sont obligatoires.';
      return res.redirect('/admin/parametres');
    }

    const result = await adminUsers.updateAdminUserName({ adminUserId, firstName, lastName });
    if (!result || !result.ok) {
      req.session.adminTeamError = 'Impossible de renommer ce compte back-office.';
      return res.redirect('/admin/parametres');
    }

    req.session.adminTeamSuccess = `Compte renommé en « ${firstName} ${lastName} ».`;
    return res.redirect('/admin/parametres');
  } catch (err) {
    return next(err);
  }
}

async function postAdminResetBackofficeUserPassword(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminTeamError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres');
    }

    if (!canManageAdminUsers(req)) {
      req.session.adminTeamError = 'Seul le compte principal peut gérer les membres du back-office.';
      return res.redirect('/admin/parametres');
    }

    const { adminUserId } = req.params;
    const nextPassword = normalizeEnvString(req.body && req.body.nextPassword);
    const nextPasswordConfirm = normalizeEnvString(req.body && req.body.nextPasswordConfirm);

    if (!nextPassword || nextPassword.length < 8) {
      req.session.adminTeamError = 'Le nouveau mot de passe employé doit faire au moins 8 caractères.';
      return res.redirect('/admin/parametres');
    }

    if (nextPassword !== nextPasswordConfirm) {
      req.session.adminTeamError = 'Les deux mots de passe employés ne correspondent pas.';
      return res.redirect('/admin/parametres');
    }

    const result = await adminUsers.updateAdminUserPasswordByOwner({
      adminUserId,
      nextPassword,
    });

    if (!result || !result.ok) {
      req.session.adminTeamError = result && result.reason === 'owner_locked'
        ? 'Le mot de passe du compte principal doit être changé depuis la zone de mot de passe du compte connecté.'
        : 'Impossible de réinitialiser ce mot de passe employé.';
      return res.redirect('/admin/parametres');
    }

    req.session.adminTeamSuccess = 'Mot de passe employé mis à jour.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Mot de passe employé mis à jour.' });
    return res.redirect('/admin/parametres');
  } catch (err) {
    return next(err);
  }
}

async function postAdminChangeOwnPassword(req, res, next) {
  try {
    /* Formulaire aussi présent sur « Mon compte » (/admin/profil/securite),
       seule page qu'un employé peut ouvrir : /admin/parametres lui est
       interdite, il ne pouvait donc pas changer son propre mot de passe.
       On revient sur la page d'où vient le formulaire. */
    const depuisProfil = req.body && req.body.returnTo === '/admin/profil/securite';
    const fin = (type, message) => {
      if (depuisProfil) {
        req.session.profileSecurityFlash = { type: type === 'erreur' ? 'error' : 'success', message };
        return res.redirect('/admin/profil/securite');
      }
      if (type === 'erreur') req.session.adminPasswordError = message;
      else req.session.adminPasswordSuccess = message;
      return res.redirect('/admin/parametres');
    };
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      return fin('erreur', "La base de données n'est pas disponible.");
    }

    const currentAdmin = getCurrentAdminSession(req);
    if (!currentAdmin || !currentAdmin.adminUserId) {
      return fin('erreur', 'Session admin invalide. Merci de te reconnecter.');
    }

    const currentPassword = normalizeEnvString(req.body && req.body.currentPassword);
    const nextPassword = normalizeEnvString(req.body && req.body.nextPassword);
    const nextPasswordConfirm = normalizeEnvString(req.body && req.body.nextPasswordConfirm);

    if (!currentPassword || !nextPassword || !nextPasswordConfirm) {
      return fin('erreur', 'Merci de renseigner tous les champs du mot de passe.');
    }

    if (nextPassword.length < 8) {
      return fin('erreur', 'Le nouveau mot de passe doit faire au moins 8 caractères.');
    }

    if (nextPassword !== nextPasswordConfirm) {
      return fin('erreur', 'Les deux nouveaux mots de passe ne correspondent pas.');
    }

    const updated = await adminUsers.updateOwnPassword({
      adminUserId: currentAdmin.adminUserId,
      currentPassword,
      nextPassword,
    });

    if (!updated || !updated.ok) {
      return fin('erreur', updated && updated.reason === 'invalid_current_password'
        ? 'Le mot de passe actuel est incorrect.'
        : 'Impossible de mettre à jour le mot de passe pour le moment.');
    }

    if (wantsJsonResponse(req)) {
      req.session.adminPasswordSuccess = 'Mot de passe mis à jour.';
      return res.json({ ok: true, message: 'Mot de passe mis à jour.' });
    }
    return fin('ok', 'Mot de passe mis à jour.');
  } catch (err) {
    return next(err);
  }
}

async function getAdminInvoiceSettingsPage(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;
  const fallback = invoiceSettings.buildEnvFallback();

  if (!dbConnected) {
    return res.status(503).render('admin/invoice-settings', {
      title: 'Admin - Facturation',
      dbConnected,
      form: fallback,
      successMessage: null,
      errorMessage: "La base de données n'est pas disponible.",
    });
  }

  const successMessage = req.session.adminInvoiceSettingsSuccess || null;
  const errorMessage = req.session.adminInvoiceSettingsError || null;
  delete req.session.adminInvoiceSettingsSuccess;
  delete req.session.adminInvoiceSettingsError;

  const merged = await invoiceSettings.getInvoiceSettingsMergedWithFallback();

  return res.render('admin/invoice-settings', {
    title: 'Admin - Facturation',
    dbConnected,
    form: merged,
    successMessage,
    errorMessage,
  });
}

async function postAdminInvoiceSettings(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminInvoiceSettingsError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/parametres/facturation');
    }

    if (req.uploadError) {
      req.session.adminInvoiceSettingsError = req.uploadError;
      return res.redirect('/admin/parametres/facturation');
    }

    if (req.file && req.file.buffer) {
      const previous = await invoiceSettings.getInvoiceSettingsMergedWithFallback();
      const saved = await mediaStorage.saveMulterFile(req.file, {
        metadata: { scope: 'invoice-logo' },
        fallbackPrefix: 'invoice-logo',
      });

      req.body.logoUrl = saved && saved.url ? saved.url : '';

      if (previous && previous.logoUrl) {
        await mediaStorage.deleteFromUrl(previous.logoUrl);
      }
    }

    await invoiceSettings.updateInvoiceSettingsFromForm(req.body);
    req.session.adminInvoiceSettingsSuccess = 'Paramètres de facturation enregistrés.';
    if (wantsJsonResponse(req)) return res.json({ ok: true, message: 'Paramètres de facturation enregistrés.' });
    return res.redirect('/admin/parametres/facturation');
  } catch (err) {
    return next(err);
  }
}

/* ───────────────────────────────────────────────────
 * Activité panier (tracking ajouts/modifications/suppressions)
 * ─────────────────────────────────────────────────── */

async function getAdminCartActivityPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const q = getTrimmedString(req.query.q);
    const action = getTrimmedString(req.query.action);
    const period = getTrimmedString(req.query.period);

    const perPage = 30;
    const rawPage = typeof req.query.page !== 'undefined' ? String(req.query.page) : '';
    const page = Math.max(1, Number.parseInt(rawPage, 10) || 1);

    if (!dbConnected) {
      return res.render('admin/cart-activity', {
        title: 'Admin - Activité panier',
        dbConnected,
        events: [],
        filters: { q, action, period },
        pagination: {
          page: 1, perPage, totalItems: 0, totalPages: 1,
          from: 0, to: 0, hasPrev: false, hasNext: false, prevPage: 1, nextPage: 1,
        },
      });
    }

    /* Construction du filtre MongoDB */
    const query = {};

    if (action && ['add', 'update', 'remove'].includes(action)) {
      query.action = action;
    }

    if (period) {
      const now = new Date();
      const start = new Date(now);
      if (period === '24h') start.setHours(start.getHours() - 24);
      else if (period === '7d') start.setDate(start.getDate() - 7);
      else if (period === '30d') start.setDate(start.getDate() - 30);
      else if (period === '90d') start.setDate(start.getDate() - 90);

      if (['24h', '7d', '30d', '90d'].includes(period)) {
        query.createdAt = { $gte: start };
      }
    }

    if (q) {
      const rx = new RegExp(escapeRegExp(q), 'i');
      query.$or = [{ userEmail: rx }, { userName: rx }];
    }

    const totalItems = await CartEvent.countDocuments(query);
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const currentPage = Math.min(page, totalPages);
    const skip = (currentPage - 1) * perPage;

    const rawEvents = await CartEvent.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(perPage)
      .lean();

    /* Résolution des noms de produits manquants via batch lookup */
    const missingProductIds = rawEvents
      .filter((e) => !e.productName && e.productId)
      .map((e) => e.productId);

    const productNameMap = new Map();
    if (missingProductIds.length > 0) {
      const products = await Product.find({ _id: { $in: missingProductIds } })
        .select('_id name sku')
        .lean();
      for (const p of products) {
        productNameMap.set(String(p._id), { name: p.name, sku: p.sku || '' });
      }
    }

    const events = rawEvents.map((e) => {
      let productName = e.productName || '';
      let productSku = e.productSku || '';

      if (!productName && e.productId) {
        const resolved = productNameMap.get(String(e.productId));
        if (resolved) {
          productName = resolved.name;
          productSku = productSku || resolved.sku;
        }
      }

      return {
        ...e,
        productName,
        productSku,
        dateFormatted: formatDateTimeFR(e.createdAt),
      };
    });

    const pagination = {
      page: currentPage,
      perPage,
      totalItems,
      totalPages,
      from: totalItems ? skip + 1 : 0,
      to: totalItems ? skip + rawEvents.length : 0,
      hasPrev: currentPage > 1,
      hasNext: currentPage < totalPages,
      prevPage: Math.max(1, currentPage - 1),
      nextPage: Math.min(totalPages, currentPage + 1),
    };

    return res.render('admin/cart-activity', {
      title: 'Admin - Activité panier',
      dbConnected,
      events,
      filters: { q, action, period },
      pagination,
    });
  } catch (err) {
    return next(err);
  }
}

/* ──────────────────────────────────────────────
 *  Nouvelle commande manuelle — Étape 1 Client
 * ────────────────────────────────────────────── */

async function getAdminNewOrderPage(req, res, next) {
  try {
    return res.render('admin/new-order', {
      admin: req.session.admin,
      title: 'Nouvelle commande',
      active: 'orders',
    });
  } catch (err) {
    return next(err);
  }
}

async function getAdminClientSearchApi(req, res) {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length < 2) {
      return res.json({ ok: true, clients: [] });
    }

    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');

    const clients = await User.find({
      $or: [
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { companyName: regex },
      ],
    })
      .select('firstName lastName email accountType companyName siret addresses')
      .sort({ lastName: 1, firstName: 1 })
      .limit(10)
      .lean();

    return res.json({
      ok: true,
      clients: clients.map((c) => ({
        _id: c._id,
        firstName: c.firstName,
        lastName: c.lastName,
        email: c.email,
        accountType: c.accountType,
        companyName: c.companyName || '',
        address: c.addresses && c.addresses.length > 0
          ? c.addresses.find((a) => a.isDefault) || c.addresses[0]
          : null,
      })),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Erreur lors de la recherche.' });
  }
}

async function postAdminCreateClientApi(req, res) {
  try {
    const accountType = req.body.accountType === 'pro' ? 'pro' : 'particulier';
    const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
    const companyName = typeof req.body.companyName === 'string' ? req.body.companyName.trim() : '';
    const siret = typeof req.body.siret === 'string' ? req.body.siret.trim() : '';

    if (!firstName || !lastName || !email) {
      return res.status(400).json({ ok: false, error: 'Prénom, nom et email sont obligatoires.' });
    }

    const existing = await User.findOne({ email }).lean();
    if (existing) {
      return res.status(409).json({ ok: false, error: 'Un client avec cet email existe déjà.' });
    }

    const randomPassword = crypto.randomBytes(16).toString('hex');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(randomPassword, salt);

    const newUser = await User.create({
      accountType,
      firstName,
      lastName,
      email,
      passwordHash: hash,
      passwordSalt: salt,
      companyName: accountType === 'pro' ? companyName : '',
      siret: accountType === 'pro' ? siret : '',
      addresses: phone ? [{ label: 'Principale', fullName: `${firstName} ${lastName}`, phone, line1: '', postalCode: '', city: '' }] : [],
    });

    return res.json({
      ok: true,
      client: {
        _id: newUser._id,
        firstName: newUser.firstName,
        lastName: newUser.lastName,
        email: newUser.email,
        accountType: newUser.accountType,
        companyName: newUser.companyName,
        phone,
      },
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Erreur lors de la création du client.' });
  }
}

/* ──────────────────────────────────────────────
 *  Nouvelle commande manuelle — Création
 * ────────────────────────────────────────────── */

async function postAdminCreateManualOrder(req, res) {
  try {
    const body = req.body || {};
    const adminId = req.session.admin && req.session.admin.adminUserId ? req.session.admin.adminUserId : null;

    /* ── Validate client ── */
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    if (!clientId || !mongoose.Types.ObjectId.isValid(clientId)) {
      return res.status(400).json({ ok: false, error: 'Client invalide.' });
    }
    const user = await User.findById(clientId).lean();
    if (!user) {
      return res.status(400).json({ ok: false, error: 'Client introuvable.' });
    }

    /* ── Validate items ── */
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!rawItems.length) {
      return res.status(400).json({ ok: false, error: 'Aucun article dans la commande.' });
    }

    const orderItems = [];
    let itemsSubtotalCents = 0;

    for (const ri of rawItems) {
      const unitPriceCents = Math.max(0, Math.round(Number(ri.unitPriceCents) || 0));
      const quantity = Math.max(1, Math.min(99, parseInt(ri.quantity, 10) || 1));
      const discountType = ri.discountType === 'pct' ? 'pct' : 'eur';
      const discountValue = Math.max(0, parseFloat(ri.discountValue) || 0);

      let lineTotalCents = unitPriceCents * quantity;
      if (discountType === 'eur') lineTotalCents -= Math.round(discountValue * 100);
      else if (discountType === 'pct') lineTotalCents -= Math.round(lineTotalCents * discountValue / 100);
      lineTotalCents = Math.max(0, lineTotalCents);

      const productId = ri.productId && mongoose.Types.ObjectId.isValid(ri.productId) ? ri.productId : null;
      const name = typeof ri.name === 'string' ? ri.name.trim() : '';
      if (!name) continue;

      orderItems.push({
        productId: productId || undefined,
        name,
        sku: typeof ri.sku === 'string' ? ri.sku.trim() : '',
        optionsSelection: {},
        optionsSummary: '',
        unitPriceCents,
        quantity,
        lineTotalCents,
      });
      itemsSubtotalCents += lineTotalCents;
    }

    if (!orderItems.length) {
      return res.status(400).json({ ok: false, error: 'Aucun article valide.' });
    }

    /* ── Validate addresses ── */
    const shipAddr = body.shippingAddress || {};
    if (!shipAddr.fullName || !shipAddr.line1 || !shipAddr.postalCode || !shipAddr.city) {
      return res.status(400).json({ ok: false, error: 'Adresse de livraison incomplète.' });
    }
    const shippingAddress = {
      fullName: String(shipAddr.fullName || '').trim(),
      phone: String(shipAddr.phone || '').trim(),
      line1: String(shipAddr.line1 || '').trim(),
      line2: String(shipAddr.line2 || '').trim(),
      postalCode: String(shipAddr.postalCode || '').trim(),
      city: String(shipAddr.city || '').trim(),
      country: String(shipAddr.country || 'France').trim(),
    };

    const billAddr = body.billingAddress || shipAddr;
    const billingAddress = {
      fullName: String(billAddr.fullName || shippingAddress.fullName).trim(),
      phone: String(billAddr.phone || shippingAddress.phone).trim(),
      line1: String(billAddr.line1 || shippingAddress.line1).trim(),
      line2: String(billAddr.line2 || '').trim(),
      postalCode: String(billAddr.postalCode || shippingAddress.postalCode).trim(),
      city: String(billAddr.city || shippingAddress.city).trim(),
      country: String(billAddr.country || shippingAddress.country).trim(),
    };

    /* ── Shipping & totals ── */
    const shippingCostCents = Math.max(0, Math.round(Number(body.shippingCostCents) || 0));
    // « 0 % (export) » donnait 20 % (0 || 20). Seule une valeur absente vaut 20 %.
    const tvaSaisie = parseFloat(body.tvaRate);
    const tvaRate = Number.isFinite(tvaSaisie) ? Math.max(0, Math.min(100, tvaSaisie)) : 20;
    const tvaCents = Math.round(itemsSubtotalCents * tvaRate / 100);
    const totalCents = itemsSubtotalCents + tvaCents + shippingCostCents;

    /* ── Source ── */
    const source = body.source || {};
    const channelEnum = ['website', 'phone', 'email', 'whatsapp', 'leboncoin', 'marketplace', 'salon', 'manual', 'other'];
    const channel = channelEnum.includes(source.channel) ? source.channel : 'manual';

    /* ── Status ── */
    const statusEnum = ['draft', 'pending_payment', 'paid', 'processing'];
    const initialStatus = statusEnum.includes(body.initialStatus) ? body.initialStatus : 'pending_payment';
    const paymentStatus = (initialStatus === 'paid' || initialStatus === 'processing') ? 'paid' : 'pending';

    /* ── Create order ── */
    const nextNumber = await getNextOrderNumber({ date: new Date() });

    const created = await Order.create({
      userId: user._id,
      number: nextNumber.orderNumber,
      status: initialStatus,
      statusHistory: [{
        status: initialStatus,
        changedAt: new Date(),
        changedBy: req.session.admin ? (req.session.admin.firstName + ' ' + req.session.admin.lastName).trim() : 'admin',
      }],
      accountType: user.accountType,
      paymentProvider: 'manual',
      paymentStatus,
      source: { channel, detail: typeof source.detail === 'string' ? source.detail.trim() : '' },
      isManual: true,
      createdBy: adminId && mongoose.Types.ObjectId.isValid(adminId) ? adminId : undefined,
      orderType: ['standard', 'exchange', 'exchange_cloning'].includes(body.orderType) ? body.orderType : 'standard',
      noteInternal: typeof body.noteInternal === 'string' ? body.noteInternal.trim() : '',
      noteClient: typeof body.noteClient === 'string' ? body.noteClient.trim() : '',
      quoteReference: typeof body.quoteReference === 'string' ? body.quoteReference.trim() : '',
      totalCents,
      items: orderItems,
      shippingAddress,
      billingAddress,
      shippingMethod: 'manual',
      shippingCostCents,
      itemsSubtotalCents,
      clientDiscountPercent: 0,
      clientDiscountCents: 0,
      promoCode: '',
      promoDiscountCents: 0,
      itemsTotalAfterDiscountCents: itemsSubtotalCents,
    });

    /* ── Update stock for catalogue items (skip for drafts) ── */
    if (initialStatus !== 'draft') {
      for (const item of orderItems) {
        if (item.productId) {
          await Product.updateOne(
            { _id: item.productId, stockQty: { $ne: null } },
            { $inc: { stockQty: -item.quantity } }
          );
        }
      }
    }

    /* ── Send confirmation email if requested (skip for drafts) ── */
    if (initialStatus !== 'draft' && body.sendConfirmationEmail && typeof emailService.sendOrderConfirmationEmail === 'function') {
      try {
        await emailService.sendOrderConfirmationEmail({ order: created, user });
        smsService.sendOrderConfirmationSms({ order: created, user }).catch(() => {});
      } catch (emailErr) {
        /* Non-blocking — order is already created */
      }
    }

    /* Rapprochement leads : commande créée à la main déjà payée → le client
       sort de « À traiter » avec le badge « A commandé ». */
    if (initialStatus === 'paid' || initialStatus === 'processing') {
      try {
        const { markLeadsRecoveredForOrder } = require('../services/leadRecovery');
        await markLeadsRecoveredForOrder(created, { email: user && user.email ? user.email : '' });
      } catch (_) { /* non-bloquant */ }

      /* Comptoir : une vente au téléphone compte autant qu'une vente en ligne. */
      comptoir.syncOrderInBackground(created._id);
    }

    return res.json({
      ok: true,
      orderId: String(created._id),
      orderNumber: created.number,
      redirectUrl: '/admin/commandes/' + String(created._id),
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ ok: false, error: 'Conflit de numéro de commande. Veuillez réessayer.' });
    }
    return res.status(500).json({ ok: false, error: 'Erreur lors de la création de la commande.' });
  }
}

/* ──────────────────────────────────────────────
 *  Valider un brouillon → statut actif
 * ────────────────────────────────────────────── */

async function postAdminValidateDraftOrder(req, res) {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ ok: false, error: 'ID commande invalide.' });
    }

    const targetStatus = typeof req.body.status === 'string' ? req.body.status.trim() : 'pending_payment';
    const allowedTargets = new Set(['pending_payment', 'paid', 'processing']);
    const newStatus = allowedTargets.has(targetStatus) ? targetStatus : 'pending_payment';
    const sendEmail = !!req.body.sendEmail;

    const orderDoc = await Order.findById(orderId);
    if (!orderDoc) {
      return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    }
    if (orderDoc.status !== 'draft') {
      return res.status(400).json({ ok: false, error: 'Cette commande n\'est pas un brouillon.' });
    }

    const changedBy = req.session && req.session.admin
      ? `${req.session.admin.firstName || ''} ${req.session.admin.lastName || ''}`.trim() || 'admin'
      : 'admin';

    orderDoc.status = newStatus;
    orderDoc.paymentStatus = (newStatus === 'paid' || newStatus === 'processing') ? 'paid' : 'pending';
    orderDoc.statusHistory.push({
      status: newStatus,
      changedAt: new Date(),
      changedBy,
    });
    await orderDoc.save();

    /* Rapprochement leads : brouillon validé directement « payé » →
       le client sort de « À traiter » avec le badge « A commandé ». */
    if (newStatus === 'paid' || newStatus === 'processing') {
      try {
        const { markLeadsRecoveredForOrder } = require('../services/leadRecovery');
        await markLeadsRecoveredForOrder(orderDoc);
      } catch (_) { /* non-bloquant */ }

      /* Comptoir : le brouillon validé devient une vente à compter. */
      comptoir.syncOrderInBackground(orderDoc._id);
    }

    /* Decrement stock */
    if (Array.isArray(orderDoc.items)) {
      for (const item of orderDoc.items) {
        if (item.productId) {
          await Product.updateOne(
            { _id: item.productId, stockQty: { $ne: null } },
            { $inc: { stockQty: -item.quantity } }
          );
        }
      }
    }

    /* Send confirmation email */
    if (sendEmail && typeof emailService.sendOrderConfirmationEmail === 'function') {
      try {
        const user = orderDoc.userId ? await User.findById(orderDoc.userId).lean() : null;
        if (user) {
          await emailService.sendOrderConfirmationEmail({ order: orderDoc.toObject(), user });
          smsService.sendOrderConfirmationSms({ order: orderDoc.toObject(), user }).catch(() => {});
        }
      } catch (emailErr) { /* non-blocking */ }
    }

    return res.json({ ok: true, status: newStatus });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Erreur lors de la validation.' });
  }
}

// ---------------------------------------------------------------------------
// Alerts helpers
// ---------------------------------------------------------------------------

async function computeOrderAlerts() {
  const now = new Date();

  const tenDaysAgo = new Date(now);
  tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);
  const fiveDaysAgo = new Date(now);
  fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);
  const twoDaysAgo = new Date(now);
  twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);

  const activeFilter = { status: { $nin: ['cancelled', 'refunded', 'draft'] }, archived: { $ne: true }, deletedAt: null };
  // Sourcing pertinent uniquement avant expédition (payée → en prépa → étiquette).
  const sourcingScope = { status: { $in: sourcingStatus.PRESHIP_STATUSES }, archived: { $ne: true }, deletedAt: null };

  const [overdueReturns, failedClonings, pieceWaiting, cloningLong, readyToShip, sourcingToVerify, sourcingToOrder, sourcingOrdered, sourcingOverdue] = await Promise.all([
    // Retours en retard (exchange uniquement, PAS exchange_cloning)
    Order.countDocuments({ orderType: 'exchange', returnStatus: 'overdue', ...activeFilter, ...require('../services/retourConsigne').SAUF_CONSIGNE_TOUTE_RECUE }),
    // Clonages échoués non traités (> 2 jours)
    Order.countDocuments({ orderType: 'exchange_cloning', cloningStatus: 'cloning_failed', 'cloningDates.cloningCompletedAt': { $lt: twoDaysAgo }, ...activeFilter }),
    // Pièce client en attente > 10 jours
    Order.countDocuments({ orderType: 'exchange_cloning', cloningStatus: 'label_sent', 'cloningDates.labelSentAt': { $lt: tenDaysAgo }, ...activeFilter }),
    // Clonage en cours > 5 jours
    Order.countDocuments({ orderType: 'exchange_cloning', cloningStatus: 'cloning_in_progress', 'cloningDates.cloningStartedAt': { $lt: fiveDaysAgo }, ...activeFilter }),
    // Prêtes à expédier (clonage terminé, pas encore shipped)
    Order.countDocuments({ orderType: 'exchange_cloning', cloningStatus: 'cloning_done', status: { $nin: ['shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'draft'] }, archived: { $ne: true }, deletedAt: null }),
    // Appro pièce : à vérifier (inclut les commandes antérieures sans champ sourcing)
    Order.countDocuments({ ...sourcingScope, $or: [{ 'sourcing.status': 'a_verifier' }, { 'sourcing.status': null }, { 'sourcing.status': { $exists: false } }] }),
    // Appro pièce : à commander
    Order.countDocuments({ ...sourcingScope, 'sourcing.status': 'a_commander' }),
    // Appro pièce : commandée (en attente fournisseur)
    Order.countDocuments({ ...sourcingScope, 'sourcing.status': 'commandee' }),
    // Appro pièce : commandée EN RETARD (orderedAt + expectedDays dépassé)
    Order.countDocuments({
      ...sourcingScope,
      'sourcing.status': 'commandee',
      'sourcing.orderedAt': { $ne: null },
      'sourcing.expectedDays': { $gt: 0 },
      $expr: { $lt: [{ $add: ['$sourcing.orderedAt', { $multiply: ['$sourcing.expectedDays', 86400000] }] }, now] },
    }),
  ]);

  return { overdueReturns, failedClonings, pieceWaiting, cloningLong, readyToShip, sourcingToVerify, sourcingToOrder, sourcingOrdered, sourcingOverdue };
}

async function computePipelineCounts() {
  const activeFilter = { orderType: 'exchange_cloning', status: { $nin: ['cancelled', 'refunded', 'draft'] }, archived: { $ne: true }, deletedAt: null };

  const [pendingLabel, labelSent, pieceInTransit, pieceReceived, cloningInProgress, cloningDone, cloningFailed] = await Promise.all([
    Order.countDocuments({ ...activeFilter, cloningStatus: 'pending_label' }),
    Order.countDocuments({ ...activeFilter, cloningStatus: 'label_sent' }),
    Order.countDocuments({ ...activeFilter, cloningStatus: 'client_piece_in_transit' }),
    Order.countDocuments({ ...activeFilter, cloningStatus: 'client_piece_received' }),
    Order.countDocuments({ ...activeFilter, cloningStatus: 'cloning_in_progress' }),
    Order.countDocuments({ ...activeFilter, cloningStatus: 'cloning_done', status: { $nin: ['shipped', 'delivered', 'completed', 'cancelled', 'refunded', 'draft'] } }),
    Order.countDocuments({ ...activeFilter, cloningStatus: 'cloning_failed' }),
  ]);

  return { pendingLabel, labelSent, pieceInTransit, pieceReceived, cloningInProgress, cloningDone, cloningFailed };
}

async function getAdminAlertsApi(req, res) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.json({ ok: true, alerts: {}, pipeline: {} });

    const [alerts, pipeline] = await Promise.all([computeOrderAlerts(), computePipelineCounts()]);
    return res.json({ ok: true, alerts, pipeline });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Erreur serveur.' });
  }
}

// ---------------------------------------------------------------------------
// Timeline helpers
// ---------------------------------------------------------------------------

function generateTrackingUrl(carrier, trackingNumber) {
  if (!trackingNumber) return '';
  const c = (carrier || '').toLowerCase().trim();
  if (c === 'chronopost') return `https://www.chronopost.fr/tracking-no-powerful/tracking-colis-powerful?liession=${encodeURIComponent(trackingNumber)}`;
  if (c === 'colissimo') return `https://www.laposte.fr/outils/suivre-vos-envois?code=${encodeURIComponent(trackingNumber)}`;
  if (c === 'dhl') return `https://www.dhl.com/fr-fr/home/suivi.html?tracking-id=${encodeURIComponent(trackingNumber)}`;
  if (c === 'ups') return `https://www.ups.com/track?tracknum=${encodeURIComponent(trackingNumber)}`;
  if (c === 'mondial relay' || c === 'mondial_relay') return `https://www.mondialrelay.fr/suivi-de-colis/?numExp=${encodeURIComponent(trackingNumber)}`;
  return '';
}

function buildTimelineSteps(order) {
  const steps = [];
  const ot = order.orderType || 'standard';
  const cs = order.cloningStatus || null;
  const rs = order.returnStatus || 'not_applicable';
  const st = order.status || 'pending_payment';
  const cd = order.cloningDates || {};
  const rd = order.returnDates || {};
  const ct = order.cloningTracking || {};

  const paidStatuses = new Set(['paid', 'processing', 'label_created', 'shipped', 'delivered', 'completed']);
  const isPaid = paidStatuses.has(st);

  if (ot === 'exchange_cloning') {
    // ① Commande passée
    steps.push({ key: 'order_placed', label: 'Commande passée', date: order.createdAt ? formatDateTimeFR(order.createdAt) : null, state: 'done', icon: 'shopping_cart' });

    // ② Paiement
    steps.push({ key: 'payment_received', label: isPaid ? 'Paiement reçu' : 'Paiement en attente', date: isPaid && order.molliePaidAt ? formatDateTimeFR(order.molliePaidAt) : (isPaid && order.scalapayCapturedAt ? formatDateTimeFR(order.scalapayCapturedAt) : null), state: isPaid ? 'done' : (st === 'pending_payment' ? 'current' : 'future'), icon: 'payments' });

    // Cloning step states
    const cloningOrder = ['pending_label', 'label_sent', 'client_piece_in_transit', 'client_piece_received', 'cloning_in_progress', 'cloning_done'];
    const cloningIdx = cs ? cloningOrder.indexOf(cs) : -1;
    const isFailed = cs === 'cloning_failed';

    function cloningStepState(stepIdx) {
      if (!isPaid) return 'future';
      if (isFailed && stepIdx <= 3) return stepIdx < 3 ? 'done' : 'error';
      if (cloningIdx < 0) return 'future';
      if (stepIdx < cloningIdx) return 'done';
      if (stepIdx === cloningIdx) return 'current';
      return 'future';
    }

    // ③ Étiquette de récupération (pending_label=0 → current means action needed)
    steps.push({ key: 'label_sent', label: 'Étiquette de récupération envoyée', date: cd.labelSentAt ? formatDateTimeFR(cd.labelSentAt) : null, state: cloningStepState(0), icon: 'mail', action: cloningStepState(0) === 'current' ? 'mark_label_sent' : null, carrier: ct.carrier || '', trackingNumber: ct.trackingNumber || '', trackingUrl: ct.trackingUrl || generateTrackingUrl(ct.carrier, ct.trackingNumber) });

    // ④ Pièce client en transit (label_sent=1)
    steps.push({ key: 'client_piece_in_transit', label: 'Pièce client en transit', date: null, state: cloningStepState(1), icon: 'local_shipping', trackingNumber: ct.trackingNumber || '', trackingUrl: ct.trackingUrl || generateTrackingUrl(ct.carrier, ct.trackingNumber), action: cloningStepState(1) === 'current' ? 'mark_piece_in_transit' : null });

    // ⑤ Pièce client reçue (client_piece_in_transit=2)
    steps.push({ key: 'client_piece_received', label: 'Pièce client reçue chez CPF', date: cd.clientPieceReceivedAt ? formatDateTimeFR(cd.clientPieceReceivedAt) : null, state: cloningStepState(2), icon: 'inventory_2', action: cloningStepState(2) === 'current' ? 'mark_piece_received' : null });

    // ⑥ Clonage en cours (client_piece_received=3)
    steps.push({ key: 'cloning_in_progress', label: 'Clonage/programmation en cours', date: cd.cloningStartedAt ? formatDateTimeFR(cd.cloningStartedAt) : null, state: cloningStepState(3), icon: 'settings', action: cloningStepState(3) === 'current' ? 'start_cloning' : null, failAction: (cloningStepState(3) === 'current' || isFailed) ? 'mark_cloning_failed' : null, isFailed, failureNote: order.cloningFailureNote || '' });

    // ⑦ Clonage terminé (cloning_in_progress=4)
    steps.push({ key: 'cloning_done', label: 'Clonage terminé, prête à expédier', date: cd.cloningCompletedAt && !isFailed ? formatDateTimeFR(cd.cloningCompletedAt) : null, state: cloningStepState(4), icon: 'check_circle', action: cloningStepState(4) === 'current' ? 'mark_cloning_done' : null });

    // ⑧ Expédiée
    const isShipped = st === 'shipped' || st === 'delivered' || st === 'completed';
    steps.push({ key: 'shipped', label: 'Pièce clonée expédiée', date: cd.shippedToClientAt ? formatDateTimeFR(cd.shippedToClientAt) : null, state: isShipped ? 'done' : (cs === 'cloning_done' && !isShipped ? 'current' : 'future'), icon: 'local_shipping', action: cs === 'cloning_done' && !isShipped ? 'mark_shipped' : null });

    // ⑨ Livrée
    steps.push({ key: 'delivered', label: 'Livrée au client', date: st === 'delivered' || st === 'completed' ? formatDateTimeFR(order.updatedAt) : null, state: st === 'delivered' || st === 'completed' ? 'done' : 'future', icon: 'where_to_vote' });

  } else if (ot === 'exchange') {
    steps.push({ key: 'order_placed', label: 'Commande passée', date: formatDateTimeFR(order.createdAt), state: 'done', icon: 'shopping_cart' });
    steps.push({ key: 'payment_received', label: isPaid ? 'Paiement reçu' : 'Paiement en attente', date: isPaid ? (order.molliePaidAt ? formatDateTimeFR(order.molliePaidAt) : formatDateTimeFR(order.createdAt)) : null, state: isPaid ? 'done' : 'current', icon: 'payments' });

    const processingOrBeyond = new Set(['processing', 'label_created', 'shipped', 'delivered', 'completed']);
    steps.push({ key: 'processing', label: 'En préparation', date: null, state: processingOrBeyond.has(st) ? 'done' : (st === 'paid' ? 'current' : 'future'), icon: 'inventory' });

    const shippedOrBeyond = new Set(['shipped', 'delivered', 'completed']);
    steps.push({ key: 'shipped', label: 'Expédiée', date: null, state: shippedOrBeyond.has(st) ? 'done' : (st === 'processing' ? 'current' : 'future'), icon: 'local_shipping' });

    const deliveredOrBeyond = new Set(['delivered', 'completed']);
    steps.push({ key: 'delivered', label: 'Livrée', date: null, state: deliveredOrBeyond.has(st) ? 'done' : (st === 'shipped' ? 'current' : 'future'), icon: 'where_to_vote' });

    // ⑥ Retour J+30
    let returnState = 'future';
    let returnLabel = 'Retour ancien organe — J+30';
    let returnDate = null;
    if (rs === 'received' || rs === 'inspected_ok' || rs === 'inspected_nok' || require('../services/retourConsigne').consigneToutRecue(order)) { returnState = 'done'; returnDate = rd.returnReceivedAt ? formatDateTimeFR(rd.returnReceivedAt) : null; }
    else if (rs === 'overdue') { returnState = 'error'; returnLabel = 'Retour en retard !'; }
    else if (rs === 'pending' || rs === 'label_sent' || rs === 'in_transit') {
      returnState = deliveredOrBeyond.has(st) ? 'current' : 'future';
      if (rd.returnDueDate) {
        const daysLeft = Math.ceil((new Date(rd.returnDueDate).getTime() - Date.now()) / (24 * 60 * 60 * 1000));
        returnLabel = `Retour ancien organe — J+${Math.max(0, 30 - daysLeft)}/30`;
      }
    }
    steps.push({ key: 'return', label: returnLabel, date: returnDate, state: returnState, icon: 'assignment_return' });

  } else {
    // standard
    steps.push({ key: 'order_placed', label: 'Commande passée', date: formatDateTimeFR(order.createdAt), state: 'done', icon: 'shopping_cart' });
    steps.push({ key: 'payment_received', label: isPaid ? 'Paiement reçu' : 'Paiement en attente', date: isPaid ? (order.molliePaidAt ? formatDateTimeFR(order.molliePaidAt) : null) : null, state: isPaid ? 'done' : 'current', icon: 'payments' });

    const processingOrBeyond = new Set(['processing', 'label_created', 'shipped', 'delivered', 'completed']);
    steps.push({ key: 'processing', label: 'En préparation', date: null, state: processingOrBeyond.has(st) ? 'done' : (st === 'paid' ? 'current' : 'future'), icon: 'inventory' });

    const shippedOrBeyond = new Set(['shipped', 'delivered', 'completed']);
    steps.push({ key: 'shipped', label: 'Expédiée', date: null, state: shippedOrBeyond.has(st) ? 'done' : (st === 'processing' ? 'current' : 'future'), icon: 'local_shipping' });

    steps.push({ key: 'delivered', label: 'Livrée', date: null, state: (st === 'delivered' || st === 'completed') ? 'done' : (st === 'shipped' ? 'current' : 'future'), icon: 'where_to_vote' });
  }

  return steps;
}

// ---------------------------------------------------------------------------
// GET /admin/api/commandes/:id/timeline
// ---------------------------------------------------------------------------
async function getAdminOrderTimelineApi(req, res) {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(400).json({ ok: false, error: 'ID invalide.' });
    const order = await Order.findById(orderId).lean();
    if (!order) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    const steps = buildTimelineSteps(order);
    return res.json({ ok: true, steps, orderType: order.orderType || 'standard', status: order.status, cloningStatus: order.cloningStatus || null, returnStatus: order.returnStatus || 'not_applicable' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Erreur serveur.' });
  }
}

// ---------------------------------------------------------------------------
// POST /admin/api/commandes/:id/advance
// ---------------------------------------------------------------------------
async function postAdminAdvanceOrder(req, res) {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(400).json({ ok: false, error: 'ID invalide.' });

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });

    const action = typeof req.body.action === 'string' ? req.body.action.trim() : '';
    const carrier = typeof req.body.carrier === 'string' ? req.body.carrier.trim() : '';
    const trackingNumber = typeof req.body.trackingNumber === 'string' ? req.body.trackingNumber.trim() : '';
    const failureNote = typeof req.body.failureNote === 'string' ? req.body.failureNote.trim() : '';
    const note = typeof req.body.note === 'string' ? req.body.note.trim() : '';

    const changedBy = req.session && req.session.admin && req.session.admin.email
      ? String(req.session.admin.email) : 'admin';
    order._statusChangedBy = changedBy;
    order._statusChangeNote = note;

    switch (action) {
      case 'mark_label_sent': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide pour ce type de commande.' });
        if (order.cloningStatus !== 'pending_label') return res.status(400).json({ ok: false, error: 'La commande n\'est pas en attente d\'étiquette.' });
        order.cloningStatus = 'label_sent';
        if (carrier || trackingNumber) {
          order.cloningTracking = {
            carrier: carrier || order.cloningTracking.carrier || '',
            trackingNumber: trackingNumber || order.cloningTracking.trackingNumber || '',
            trackingUrl: generateTrackingUrl(carrier || order.cloningTracking.carrier, trackingNumber || order.cloningTracking.trackingNumber),
          };
        }
        break;
      }
      case 'mark_piece_in_transit': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide pour ce type de commande.' });
        if (order.cloningStatus !== 'label_sent') return res.status(400).json({ ok: false, error: 'L\'étiquette n\'a pas encore été envoyée.' });
        order.cloningStatus = 'client_piece_in_transit';
        if (carrier || trackingNumber) {
          order.cloningTracking = {
            carrier: carrier || order.cloningTracking.carrier || '',
            trackingNumber: trackingNumber || order.cloningTracking.trackingNumber || '',
            trackingUrl: generateTrackingUrl(carrier || order.cloningTracking.carrier, trackingNumber || order.cloningTracking.trackingNumber),
          };
        }
        break;
      }
      case 'mark_piece_received': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide pour ce type de commande.' });
        if (order.cloningStatus !== 'client_piece_in_transit' && order.cloningStatus !== 'label_sent') return res.status(400).json({ ok: false, error: 'Transition invalide.' });
        order.cloningStatus = 'client_piece_received';
        break;
      }
      case 'start_cloning': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide pour ce type de commande.' });
        if (order.cloningStatus !== 'client_piece_received') return res.status(400).json({ ok: false, error: 'La pièce client n\'a pas été reçue.' });
        order.cloningStatus = 'cloning_in_progress';
        break;
      }
      case 'mark_cloning_done': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide pour ce type de commande.' });
        if (order.cloningStatus !== 'cloning_in_progress') return res.status(400).json({ ok: false, error: 'Le clonage n\'est pas en cours.' });
        order.cloningStatus = 'cloning_done';
        break;
      }
      case 'mark_cloning_failed': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide pour ce type de commande.' });
        if (!failureNote) return res.status(400).json({ ok: false, error: 'Veuillez indiquer la raison de l\'échec.' });
        order.cloningStatus = 'cloning_failed';
        order.cloningFailureNote = failureNote;
        order._statusChangeNote = `Clonage échoué : ${failureNote}`;
        break;
      }
      case 'retry_cloning': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide.' });
        if (order.cloningStatus !== 'cloning_failed') return res.status(400).json({ ok: false, error: 'Le clonage n\'est pas en échec.' });
        order.cloningStatus = 'cloning_in_progress';
        order.cloningFailureNote = '';
        if (!order.cloningDates) order.cloningDates = {};
        order.cloningDates.cloningStartedAt = new Date();
        order.cloningDates.cloningCompletedAt = null;
        order._statusChangeNote = 'Nouvelle tentative de clonage';
        break;
      }
      case 'skip_cloning': {
        if (order.orderType !== 'exchange_cloning' && order.orderType !== 'standalone_cloning') return res.status(400).json({ ok: false, error: 'Action invalide.' });
        if (order.cloningStatus !== 'cloning_failed') return res.status(400).json({ ok: false, error: 'Le clonage n\'est pas en échec.' });
        order.cloningStatus = 'cloning_done';
        order._statusChangeNote = note || 'Envoi sans clonage (programmation VIN)';
        break;
      }
      case 'mark_shipped': {
        if (order.status === 'shipped' || order.status === 'delivered' || order.status === 'completed') {
          return res.status(400).json({ ok: false, error: 'Commande déjà expédiée.' });
        }
        order.status = 'shipped';
        if (order.orderType === 'exchange_cloning' || order.orderType === 'standalone_cloning') {
          if (!order.cloningDates) order.cloningDates = {};
          order.cloningDates.shippedToClientAt = new Date();
        }
        break;
      }
      default:
        return res.status(400).json({ ok: false, error: `Action inconnue : "${action}"` });
    }

    await order.save();

    // Send cloning step emails to client
    const emailStepMap = {
      mark_piece_received: 'piece_received',
      mark_cloning_done: 'cloning_done',
      mark_cloning_failed: 'cloning_failed',
    };
    const emailStep = emailStepMap[action];
    if (emailStep && order.userId) {
      try {
        const clientUser = await User.findById(order.userId).select('_id email firstName smsOptIn').lean();
        if (clientUser && clientUser.email) {
          await emailService.sendCloningStepEmail({
            order: order.toObject ? order.toObject() : order,
            user: clientUser,
            step: emailStep,
          });
          const smsStepMap = { piece_received: 'piece_received', cloning_done: 'cloning_done', cloning_failed: 'cloning_failed' };
          if (smsStepMap[emailStep]) {
            smsService.sendCloningStepSms({ order: order.toObject ? order.toObject() : order, user: clientUser, step: smsStepMap[emailStep] }).catch(() => {});
          }
        }
      } catch (emailErr) {
        console.error('[advance-email] Erreur envoi email clonage:', emailErr && emailErr.message ? emailErr.message : emailErr);
      }
    }

    // Return fresh timeline
    const freshOrder = await Order.findById(orderId).lean();
    const steps = buildTimelineSteps(freshOrder);
    return res.json({ ok: true, steps, status: freshOrder.status, cloningStatus: freshOrder.cloningStatus, returnStatus: freshOrder.returnStatus });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Erreur serveur.' });
  }
}

// ============================================================
// 2FA TOTP — login second step + profile management
// ============================================================
const twoFactorService = require('../services/twoFactorService');

function getAdminLogin2fa(req, res) {
  const pending = req.session && req.session.adminPending2fa;
  if (!pending) return res.redirect('/admin/connexion');
  return res.render('admin/login-2fa', {
    title: 'Vérification 2FA',
    errorMessage: req.session.adminLogin2faError || null,
    returnTo: pending.returnTo || '/admin',
  });
}

async function postAdminLogin2fa(req, res) {
  const pending = req.session && req.session.adminPending2fa;
  if (!pending) return res.redirect('/admin/connexion');
  // Expire après 5 min
  if (Date.now() - pending.startedAt > 5 * 60 * 1000) {
    delete req.session.adminPending2fa;
    return res.redirect('/admin/connexion');
  }
  const code = String((req.body && req.body.code) || '').trim();
  if (!code) {
    req.session.adminLogin2faError = 'Code requis.';
    return res.redirect('/admin/connexion/2fa');
  }
  try {
    const adminUser = await AdminUser.findById(pending.adminUserId);
    if (!adminUser) return res.redirect('/admin/connexion');
    let ok = twoFactorService.verify(adminUser.twoFactorSecret, code, 1);
    if (!ok) {
      // Tentative avec code de secours
      const consumed = twoFactorService.consumeBackupCode(adminUser.twoFactorBackupCodes || [], code);
      if (consumed.ok) {
        adminUser.twoFactorBackupCodes = consumed.remaining;
        await adminUser.save();
        ok = true;
      }
    }
    if (!ok) {
      req.session.adminLogin2faError = 'Code invalide.';
      try { require('../services/auditLogger').log({ req, action: 'admin.2fa.failed', entityType: 'admin_user', entityId: String(adminUser._id) }); } catch (_) {}
      return res.redirect('/admin/connexion/2fa');
    }
    // Succès : on connecte
    const sessionAdmin = pending.sessionAdmin;
    const returnTo = pending.returnTo || defaultLandingForRole(sessionAdmin && sessionAdmin.role);
    const landingUrl = resolveLoginLandingUrl(sessionAdmin && sessionAdmin.role, returnTo);
    delete req.session.adminPending2fa;
    delete req.session.adminLogin2faError;
    try { require('../services/auditLogger').log({ req, action: 'admin.2fa.success', entityType: 'admin_user', entityId: String(adminUser._id) }); } catch (_) {}

    if (req.session && typeof req.session.regenerate === 'function') {
      return req.session.regenerate((err) => {
        if (err) return res.redirect('/admin/connexion');
        req.session.admin = sessionAdmin;
        return req.session.save(() => res.redirect(landingUrl));
      });
    }
    req.session.admin = sessionAdmin;
    return req.session.save(() => res.redirect(landingUrl));
  } catch (e) {
    console.error('[2fa] postLogin', e.message);
    req.session.adminLogin2faError = 'Erreur serveur.';
    return res.redirect('/admin/connexion/2fa');
  }
}

async function getAdminProfileSecurity(req, res) {
  const sess = req.session && req.session.admin;
  if (!sess || !sess.adminUserId) return res.redirect('/admin/connexion');
  const user = await AdminUser.findById(sess.adminUserId).lean();
  if (!user) return res.redirect('/admin/connexion');
  const flash = req.session.profileSecurityFlash || null;
  delete req.session.profileSecurityFlash;
  const setupSecret = req.session.adminPendingTotpSecret || null;
  const otpauthUrl = setupSecret ? twoFactorService.otpauthUrl({ secret: setupSecret, label: user.email }) : null;
  const backupCodes = req.session.adminTotpBackupCodes || null;
  delete req.session.adminTotpBackupCodes;
  return res.render('admin/profile-security', {
    title: 'Sécurité — Mon profil',
    twoFactorEnabled: !!user.twoFactorEnabled,
    twoFactorActivatedAt: user.twoFactorActivatedAt,
    currentRole: user.role,
    setupSecret,
    otpauthUrl,
    backupCodes,
    flashMessage: flash && flash.message,
    flashType: flash && flash.type,
  });
}

async function postSetupTwoFactor(req, res) {
  const sess = req.session && req.session.admin;
  if (!sess || !sess.adminUserId) return res.redirect('/admin/connexion');
  const secret = twoFactorService.generateSecret();
  req.session.adminPendingTotpSecret = secret;
  return res.redirect('/admin/profil/securite');
}

async function postConfirmTwoFactor(req, res) {
  const sess = req.session && req.session.admin;
  if (!sess || !sess.adminUserId) return res.redirect('/admin/connexion');
  const secret = String((req.body && req.body.secret) || req.session.adminPendingTotpSecret || '');
  const code = String((req.body && req.body.code) || '').trim();
  if (!secret || !twoFactorService.verify(secret, code, 1)) {
    req.session.profileSecurityFlash = { type: 'error', message: 'Code invalide. Vérifiez votre application 2FA et réessayez.' };
    return res.redirect('/admin/profil/securite');
  }
  const backups = twoFactorService.generateBackupCodes(8);
  await AdminUser.updateOne(
    { _id: sess.adminUserId },
    {
      $set: {
        twoFactorEnabled: true,
        twoFactorSecret: secret,
        twoFactorBackupCodes: backups,
        twoFactorActivatedAt: new Date(),
      },
    }
  );
  delete req.session.adminPendingTotpSecret;
  req.session.adminTotpBackupCodes = backups;
  req.session.profileSecurityFlash = { type: 'success', message: '2FA activée. Conservez vos codes de secours en lieu sûr.' };
  try { require('../services/auditLogger').log({ req, action: 'admin.2fa.enabled', entityType: 'admin_user', entityId: String(sess.adminUserId) }); } catch (_) {}
  return res.redirect('/admin/profil/securite');
}

async function postDisableTwoFactor(req, res) {
  const sess = req.session && req.session.admin;
  if (!sess || !sess.adminUserId) return res.redirect('/admin/connexion');
  const password = String((req.body && req.body.password) || '');
  if (!password) {
    req.session.profileSecurityFlash = { type: 'error', message: 'Mot de passe requis.' };
    return res.redirect('/admin/profil/securite');
  }
  try {
    await ensureAdminUserStoreReady();
    const ok = await adminUsers.authenticateAdminUser({ email: sess.email, password });
    if (!ok) {
      req.session.profileSecurityFlash = { type: 'error', message: 'Mot de passe incorrect.' };
      return res.redirect('/admin/profil/securite');
    }
    await AdminUser.updateOne(
      { _id: sess.adminUserId },
      { $set: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorBackupCodes: [], twoFactorActivatedAt: null } }
    );
    req.session.profileSecurityFlash = { type: 'success', message: '2FA désactivée.' };
    try { require('../services/auditLogger').log({ req, action: 'admin.2fa.disabled', entityType: 'admin_user', entityId: String(sess.adminUserId) }); } catch (_) {}
  } catch (e) {
    console.error('[2fa] disable', e.message);
    req.session.profileSecurityFlash = { type: 'error', message: 'Erreur serveur.' };
  }
  return res.redirect('/admin/profil/securite');
}

/**
 * Re-capture manuelle d'une commande Scalapay autorisée mais non capturée.
 * Utile pour rattraper les commandes orphelines (client qui n'est pas revenu
 * sur le site après avoir validé son paiement Scalapay).
 */
async function postAdminRecaptureScalapayOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      req.session.adminOrderError = 'Identifiant de commande invalide.';
      return res.redirect('/admin/commandes');
    }

    const order = await Order.findById(orderId).lean();
    if (!order) {
      req.session.adminOrderError = 'Commande introuvable.';
      return res.redirect('/admin/commandes');
    }

    if (order.paymentProvider !== 'scalapay' || !order.scalapayOrderToken) {
      req.session.adminOrderError = 'Cette commande n\'est pas une commande Scalapay.';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    if (order.scalapayCapturedAt) {
      req.session.adminOrderSuccess = 'Cette commande a déjà été capturée.';
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    // Délégué au controller checkout pour mutualiser la logique
    const { reconcileScalapayOrder } = require('./checkoutController');
    const result = await reconcileScalapayOrder(order, { wasCancelled: false });

    if (!result.ok) {
      req.session.adminOrderError = `Échec de la réconciliation Scalapay : ${result.error}${result.errorMessage ? ' — ' + result.errorMessage : ''}`;
      return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
    }

    if (result.captured) {
      req.session.adminOrderSuccess = `Commande capturée avec succès (statut Scalapay : ${result.scalapayStatus}).`;
    } else if (result.captureError) {
      req.session.adminOrderError = `Capture Scalapay refusée : ${result.captureError}`;
    } else {
      req.session.adminOrderSuccess = `Statut Scalapay mis à jour : ${result.scalapayStatus} (paymentStatus: ${result.paymentStatus}). Aucune capture nécessaire.`;
    }

    return res.redirect(`/admin/commandes/${encodeURIComponent(orderId)}`);
  } catch (err) {
    return next(err);
  }
}

// ─── Visiteurs : timeline forensic ─────────────────────────────────────
async function getAdminVisitorsListPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const period = typeof req.query.period === 'string' ? req.query.period.trim() : '24h';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const campaign = typeof req.query.campaign === 'string' ? req.query.campaign.trim() : '';
    const converted = typeof req.query.converted === 'string' ? req.query.converted.trim() : '';
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';

    const filters = { period: period || '24h', source, campaign, converted, search };

    if (!dbConnected) {
      return res.render('admin/visitors-list', {
        title: `Admin - Visiteurs - ${brand.NAME}`,
        dbConnected,
        sessions: [],
        filters,
        formatEuro,
        formatDateTimeFR,
      });
    }

    const sessions = await listRecentSessions({ period, source, campaign, converted, search, limit: 100 });
    return res.render('admin/visitors-list', {
      title: `Admin - Visiteurs - ${brand.NAME}`,
      dbConnected,
      sessions,
      filters,
      formatEuro,
      formatDateTimeFR,
    });
  } catch (err) {
    return next(err);
  }
}

async function getAdminVisitorDetailPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionId = req.params.sessionId || '';

    if (!dbConnected || !sessionId) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    const data = await getSessionTimeline(sessionId);
    if (!data) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    return res.render('admin/visitor-detail', {
      title: `Admin - Visiteur ${sessionId.slice(0, 8)} - ${brand.NAME}`,
      dbConnected,
      data,
      formatEuro,
      formatDateTimeFR,
    });
  } catch (err) {
    return next(err);
  }
}

// API JSON pour le polling 5s du detail visiteur (rafraîchit la timeline en place)
async function getAdminVisitorEventsApi(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionId = req.params.sessionId || '';
    if (!dbConnected || !sessionId) return res.status(404).json({ ok: false });
    const data = await getSessionTimeline(sessionId);
    if (!data) return res.status(404).json({ ok: false });
    return res.json({
      ok: true,
      eventsCount: data.events.length,
      lastSeenAt: data.summary.lastSeenAt,
      // On renvoie une représentation minimale des events pour réactualiser
      events: data.events.map((e) => ({
        type: e.type,
        page: e.page,
        productName: e.productName,
        target: e.target,
        searchQuery: e.searchQuery,
        cart: e.cart,
        orderNumber: e.orderNumber,
        orderTotalCents: e.orderTotalCents,
        meta: e.meta,
        interaction: e.interaction,
        funnelStep: e.funnelStep,
        createdAt: e.createdAt,
      })),
    });
  } catch (err) {
    return next(err);
  }
}

// ─── Marketing dashboard ────────────────────────────────────────────────
async function getAdminMarketingPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    const period = typeof req.query.period === 'string' ? req.query.period.trim() : '';
    const model = typeof req.query.model === 'string' ? req.query.model.trim() : '';
    const sortField = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
    const sortDir = typeof req.query.order === 'string' ? req.query.order.trim() : '';
    const from = typeof req.query.from === 'string' ? req.query.from.trim() : '';
    const to = typeof req.query.to === 'string' ? req.query.to.trim() : '';

    if (!dbConnected) {
      return res.render('admin/marketing', {
        title: `Admin - Marketing - ${brand.NAME}`,
        dbConnected,
        rows: [],
        totals: { visits: 0, orders: 0, revenueCents: 0, aovCents: 0, conversionRate: 0 },
        filters: { period: period || '30d', model: model || 'last', sort: sortField || 'revenue', order: sortDir || 'desc', from: '', to: '' },
        formatEuro,
      });
    }

    const data = await getMarketingDashboardData({ period, model, sortField, sortDir, from, to });

    return res.render('admin/marketing', {
      title: `Admin - Marketing - ${brand.NAME}`,
      dbConnected,
      rows: data.rows,
      totals: data.totals,
      filters: { period: data.period, model: data.model, sort: data.sortField, order: data.sortDir, from: data.from || '', to: data.to || '' },
      formatEuro,
    });
  } catch (err) {
    return next(err);
  }
}

/* ════════════════════════════════════════════════════════════════
 * /admin/finance — tableau de bord financier (owner uniquement)
 * KPI : CA TTC/HT, marge brute, COGS, ticket moyen, taux remboursement,
 * top produits par CA et par marge, tendance 12 mois.
 * ════════════════════════════════════════════════════════════════ */
async function getAdminFinancePage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;

    /* Période : ?period=YYYY-MM, défaut = mois courant */
    const periodParam = typeof req.query.period === 'string' ? req.query.period.trim() : '';
    const now = new Date();
    let year = now.getFullYear();
    let month = now.getMonth() + 1;
    const m = /^(\d{4})-(\d{1,2})$/.exec(periodParam);
    if (m) { year = parseInt(m[1], 10); month = parseInt(m[2], 10); }

    if (!dbConnected) {
      return res.render('admin/finance', {
        title: `Admin - Finance - ${brand.NAME}`,
        dbConnected: false,
        summary: null, trend: [],
        period: buildFinancePeriodNav(year, month),
      });
    }

    const financeService = require('../services/financeService');
    /* Mois précédent : pour le calcul des deltas (CA +12%, profit -3%) */
    const prevDate = new Date(year, month - 2, 1);
    const prevYear = prevDate.getFullYear();
    const prevMonth = prevDate.getMonth() + 1;

    const [summary, prevSummary, trend, expensesCategoryLabels] = await Promise.all([
      financeService.getMonthlySummary(year, month),
      financeService.getMonthlySummary(prevYear, prevMonth),
      financeService.getTwelveMonthTrend(new Date(year, month - 1, 1)),
      Promise.resolve(require('../services/expenseService').CATEGORY_LABELS),
    ]);

    return res.render('admin/finance', {
      title: `Admin - Finance - ${brand.NAME}`,
      dbConnected: true,
      summary, prevSummary, trend, expensesCategoryLabels,
      period: buildFinancePeriodNav(year, month),
    });
  } catch (err) {
    return next(err);
  }
}

function buildFinancePeriodNav(year, month) {
  const current = new Date(year, month - 1, 1);
  const prev = new Date(year, month - 2, 1);
  const next = new Date(year, month, 1);
  return {
    currentLabel: current.toLocaleString('fr-FR', { month: 'long', year: 'numeric' }),
    currentPeriod: `${year}-${String(month).padStart(2, '0')}`,
    prevPeriod: `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`,
    nextPeriod: `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`,
    year, month,
  };
}

/* =========================================================================
 * IMPORT / EXPORT PRODUITS PAR JSON
 *
 * - POST /admin/api/products/import : crée des produits depuis un tableau JSON
 *   à clés FR. Validation par produit + rapport d'erreurs ; un produit invalide
 *   n'est PAS créé (les autres le sont). Import en « brouillon » par défaut.
 * - GET  /admin/catalogue/:productId/export : renvoie un produit existant au
 *   format JSON d'import (sert de modèle réutilisable).
 *
 * Réutilise les mêmes helpers que la création via le formulaire
 * (parsePriceToCents, slugify, clampInt, upsertSpecPair) → parité garantie.
 * ========================================================================= */

// Prix d'import : accepte un nombre (en euros) ou une chaîne ("1 200,50 €").
function parseImportPriceCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.round(value * 100);
  }
  if (typeof value === 'string') return parsePriceToCents(value);
  return null;
}

function importStr(value) {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  return String(value).trim();
}

function importStrArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => importStr(v)).filter(Boolean);
}

function importNonNegInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n);
}

// Résout une liste de slugs de blocs (import) en ObjectIds via la map du ctx.
// Retourne { ids, unknown } (slugs inconnus rapportés en avertissement).
function resolveImportInfoBlocks(rawBlocs, bySlugMap) {
  const arr = Array.isArray(rawBlocs) ? rawBlocs : (typeof rawBlocs === 'string' ? [rawBlocs] : []);
  const seen = new Set();
  const ids = [];
  const unknown = [];
  for (const s of arr) {
    const slug = slugify(String(s || ''));
    if (!slug) continue;
    const id = bySlugMap && bySlugMap.get(slug);
    if (id) {
      if (!seen.has(slug)) { seen.add(slug); ids.push(id); }
    } else if (!unknown.includes(slug)) {
      unknown.push(slug);
    }
  }
  return { ids, unknown };
}

// Mappe + valide un produit du JSON d'import (mode CRÉATION).
// ctx = { categoryNames:Set<lower>, shippingByName:Map<lower,ObjectId>,
//         existingSlugById:Map<slug,productId>, batchSlugs:Set<string> }
// Parse le champ `stock` de l'import → { ok, value } où value = entier ≥ 0 ou null.
function parseImportStock(v) {
  if (v === null) return { ok: true, value: null };
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return { ok: true, value: v };
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '') return { ok: true, value: null };
    const n = Number(s);
    if (Number.isInteger(n) && n >= 0) return { ok: true, value: n };
  }
  return { ok: false };
}

// Normalise les clés Mongoose écrites → noms « API » lisibles pour le champ
// `fields` de la réponse d'import (imageUrl/galleryUrls/… → « images »).
function normalizeImportFields(keys) {
  const out = [];
  let hasImages = false;
  for (const k of keys) {
    if (k === 'imageUrl' || k === 'galleryUrls' || k === 'galleryTypes') { hasImages = true; continue; }
    out.push(k);
  }
  if (hasImages) out.push('images');
  return out;
}

function mapAndValidateImportProduct(raw, ctx) {
  const errors = [];
  const warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { errors: ['Entrée invalide : un objet JSON est attendu.'], warnings, createData: null, statut: 'brouillon' };
  }

  const name = importStr(raw.nom);
  if (!name) errors.push('Champ « nom » manquant.');

  const priceCents = parseImportPriceCents(raw.prix_ttc);
  if (priceCents === null) errors.push('Champ « prix_ttc » manquant ou invalide.');

  const category = importStr(raw.categorie);
  if (!category) {
    errors.push('Champ « categorie » manquant.');
  } else if (category.toLowerCase() !== 'autre' && !ctx.categoryNames.has(category.toLowerCase())) {
    errors.push(`Catégorie inconnue : « ${category} ».`);
  }

  let shippingClassId = null;
  const shippingName = importStr(raw.classe_expedition);
  if (shippingName) {
    const id = ctx.shippingByName.get(shippingName.toLowerCase());
    if (!id) errors.push(`Classe d'expédition inconnue : « ${shippingName} ».`);
    else shippingClassId = id;
  }

  const metaTitle = importStr(raw.meta_title);
  if (metaTitle && (metaTitle.length < 50 || metaTitle.length > 60)) {
    errors.push(`meta_title hors plage 50–60 caractères (actuel : ${metaTitle.length}).`);
  }
  const metaDescription = importStr(raw.meta_description);
  if (metaDescription && (metaDescription.length < 140 || metaDescription.length > 160)) {
    warnings.push(`meta_description hors plage conseillée 140–160 caractères (actuel : ${metaDescription.length}).`);
  }

  const consigneRaw = (raw.consigne && typeof raw.consigne === 'object') ? raw.consigne : {};
  const consigneEnabled = consigneRaw.active === true;
  let consigneAmountCents = 0;
  if (consigneEnabled) {
    const amt = parseImportPriceCents(consigneRaw.montant);
    if (amt === null) errors.push('consigne.montant invalide alors que la consigne est active.');
    else consigneAmountCents = amt;
  }
  const consigneDelayDays = clampInt(
    consigneRaw.delai_jours != null ? consigneRaw.delai_jours : 30,
    { min: 0, max: 3650, fallback: 30 }
  );

  // Stock (optionnel) : entier ≥ 0 ou null (= stock non géré).
  let stockQty = null;
  if (importHas(raw, 'stock')) {
    const parsed = parseImportStock(raw.stock);
    if (!parsed.ok) errors.push('« stock » doit être un entier ≥ 0 ou null.');
    else stockQty = parsed.value;
  }

  const type = importStr(raw.type);
  const programmation = importStr(raw.programmation);
  const etat = importStr(raw.etat_affiche);
  const resume = importStr(raw.resume);
  const description = importStr(raw.description);

  const warrantyMonths = importNonNegInt(raw.garantie_mois, 0);
  const warrantyText = importStr(raw.garantie_detail);
  // Badge garantie (haut-gauche) dérivé de la garantie.
  const badgeTopLeft = warrantyMonths > 0
    ? `Garantie ${warrantyMonths} mois`
    : (warrantyText ? warrantyText.slice(0, 40) : '');

  const cards = importStrArray(raw.badges).slice(0, 4);

  let compatibility = [];
  if (raw.compatibilites != null) {
    if (!Array.isArray(raw.compatibilites)) {
      errors.push('« compatibilites » doit être un tableau.');
    } else {
      compatibility = raw.compatibilites
        .map((c) => ({
          make: importStr(c && c.marque),
          model: importStr(c && c.modele),
          years: importStr(c && c.annees),
          engine: importStr(c && c.motorisation),
          kw: importNonNegInt(c && c.kw, 0),
          ch: importNonNegInt(c && c.ch, 0),
        }))
        .filter((c) => c.make || c.model || c.years || c.engine);
    }
  }

  let faqs = [];
  if (Array.isArray(raw.faq)) {
    faqs = raw.faq
      .map((f) => ({ question: importStr(f && f.question), answer: importStr(f && f.reponse) }))
      .filter((f) => f.question && f.answer);
  }

  let reconditioningSteps = [];
  if (Array.isArray(raw.etapes_reconditionnement)) {
    reconditioningSteps = raw.etapes_reconditionnement
      .map((s) => ({ title: importStr(s && s.type), description: importStr(s && s.description) }))
      .filter((s) => s.title || s.description);
  }

  const specs = [];
  if (type) upsertSpecPair(specs, 'type', 'Type', type);
  if (programmation) upsertSpecPair(specs, 'programmation', 'Programmation', programmation);

  const imageUrl = importStr(raw.image_url || raw.image);
  const galleryUrls = importStrArray(raw.images);
  const galleryTypes = galleryUrls.map(() => 'image');

  let slug = slugNouvelleFiche(importStr(raw.slug), name);
  if (ctx.existingSlugById.has(slug) || ctx.batchSlugs.has(slug)) {
    errors.push(`Slug déjà utilisé : « ${slug} ». Renseignez un « slug » unique.`);
  }

  let statut = importStr(raw.statut).toLowerCase();
  if (statut !== 'publie' && statut !== 'brouillon') statut = 'brouillon';
  let isPublished = statut === 'publie';
  // Garde-fou : on ne publie pas un produit incomplet → rétrograde en brouillon.
  if (isPublished) {
    const missing = [];
    if (!type) missing.push('type');
    if (!etat) missing.push('etat_affiche');
    if (!resume) missing.push('resume');
    if (!description) missing.push('description');
    if (!imageUrl && !galleryUrls.length) missing.push('image');
    if (missing.length) {
      isPublished = false;
      statut = 'brouillon';
      warnings.push(`Publication refusée (manque : ${missing.join(', ')}) → importé en brouillon.`);
    }
  }

  // Blocs d'information par slug (facultatif). Slugs inconnus → avertissement.
  let infoBlockIds = [];
  if (raw.blocs_information != null) {
    const resolved = resolveImportInfoBlocks(raw.blocs_information, ctx.infoBlockBySlug);
    infoBlockIds = resolved.ids;
    if (resolved.unknown.length) warnings.push(`Bloc(s) d'information inconnu(s) ignoré(s) : ${resolved.unknown.join(', ')}.`);
  }

  const optionsCreation = importOptionsAjouter(raw, ctx, [], errors);
  if (errors.length) return { errors, warnings, createData: null, statut };

  // Réserve le slug pour éviter les collisions intra-lot.
  ctx.batchSlugs.add(slug);

  const createData = {
    name,
    sku: importStr(raw.sku),
    engineCode: importStr(raw.code_moteur),
    brand: importStr(raw.marque),
    slug,
    category: category || 'Autre',
    shippingClassId,
    shippingDelayText: importStr(raw.delai_expedition),
    compatibleReferences: importStrArray(raw.references_compatibles),
    priceCents,
    vatRecoverable: raw.tva_recuperable === true,
    compareAtPriceCents: null,
    costCents: null,
    consigne: {
      enabled: consigneEnabled && consigneAmountCents > 0,
      amountCents: consigneAmountCents,
      delayDays: consigneDelayDays,
      chargeUpfront: consigneRaw.encaissee === true,
    },
    inStock: true,
    stockQty,
    imageUrl,
    badges: { topLeft: badgeTopLeft, condition: etat, cards },
    galleryUrls,
    galleryTypes,
    shortDescription: resume,
    description,
    keyPoints: importStrArray(raw.points_techniques),
    specs,
    inclusions: importStrArray(raw.inclus),
    exclusions: importStrArray(raw.non_inclus),
    warranty: { months: warrantyMonths, text: warrantyText },
    reconditioningSteps,
    compatibility,
    faqs,
    relatedBlogPostIds: [],
    infoBlockIds,
    options: optionsCreation || [],
    optionTemplateIds: extractProductOptionTemplateObjectIds(optionsCreation || []),
    media: { videoUrl: '' },
    seo: { metaTitle, metaDescription },
    isPublished,
    sections: {
      showKeyPoints: true,
      showSpecs: true,
      showReconditioning: true,
      showCompatibility: true,
      showFaq: true,
      showVideo: true,
      showSupportBox: true,
      showRelatedProducts: true,
    },
  };

  return { errors: [], warnings, createData, statut };
}

/* Options de la bibliothèque (« Options produit ») ajoutées par leur clé :
   "options_ajouter": ["garantie_main_oeuvre"]. Les options déjà sur la fiche
   sont gardées et une clé déjà présente n'est pas ajoutée deux fois. Renvoie
   la liste complète, ou null s'il n'y a rien à ajouter. */
function importOptionsAjouter(raw, ctx, existingOptions, errors) {
  if (!importHas(raw, 'options_ajouter')) return null;
  if (!Array.isArray(raw.options_ajouter)) {
    errors.push('« options_ajouter » doit être un tableau de clés d\'options.');
    return null;
  }
  const actuelles = productOptions.normalizeProductOptions(Array.isArray(existingOptions) ? existingOptions : []);
  const presentes = new Set(actuelles.map((o) => importStr(o && o.key)));
  const ajout = [];
  for (const cle of importStrArray(raw.options_ajouter)) {
    if (presentes.has(cle)) continue;
    const modele = ctx.optionTemplatesByKey ? ctx.optionTemplatesByKey.get(cle) : null;
    if (!modele) {
      errors.push(`Option « ${cle} » introuvable dans la bibliothèque des options produit.`);
      continue;
    }
    const option = productOptions.buildOptionFromTemplate(modele);
    if (option) {
      ajout.push(option);
      presentes.add(cle);
    }
  }
  return ajout.length ? [...actuelles, ...ajout] : null;
}

// Présence d'une clé dans le JSON (patch partiel : seuls les champs présents
// sont écrasés).
function importHas(raw, key) {
  return Object.prototype.hasOwnProperty.call(raw, key);
}

// Construit un patch $set (mode MISE À JOUR par SKU). Ne touche QUE les champs
// présents dans le JSON ; ne touche JAMAIS aux images existantes. Valide
// uniquement les champs envoyés. `existing` = fiche actuelle (lean).
function buildImportUpdate(raw, ctx, existing) {
  const errors = [];
  const warnings = [];
  const set = {};

  if (importHas(raw, 'nom')) {
    const name = importStr(raw.nom);
    if (!name) errors.push('« nom » présent mais vide.');
    else set.name = name;
  }
  if (importHas(raw, 'prix_ttc')) {
    const c = parseImportPriceCents(raw.prix_ttc);
    if (c === null) errors.push('« prix_ttc » invalide.');
    else set.priceCents = c;
  }
  if (importHas(raw, 'tva_recuperable')) set.vatRecoverable = raw.tva_recuperable === true;
  if (importHas(raw, 'stock')) {
    const parsed = parseImportStock(raw.stock);
    if (!parsed.ok) errors.push('« stock » doit être un entier ≥ 0 ou null.');
    else set.stockQty = parsed.value;
  }
  if (importHas(raw, 'categorie')) {
    const cat = importStr(raw.categorie);
    if (!cat) errors.push('« categorie » présente mais vide.');
    else if (cat.toLowerCase() !== 'autre' && !ctx.categoryNames.has(cat.toLowerCase())) {
      errors.push(`Catégorie inconnue : « ${cat} ».`);
    } else set.category = cat;
  }
  if (importHas(raw, 'marque')) set.brand = importStr(raw.marque);
  // Le SKU sert de clé de correspondance : on ne le réécrit que s'il change
  // réellement (sinon « { sku, faq } » ne doit toucher QUE la FAQ).
  if (importHas(raw, 'sku')) {
    const newSku = importStr(raw.sku);
    if (newSku && newSku !== importStr(existing.sku)) set.sku = newSku;
  }
  if (importHas(raw, 'code_moteur')) set.engineCode = importStr(raw.code_moteur);
  if (importHas(raw, 'references_compatibles')) set.compatibleReferences = importStrArray(raw.references_compatibles);
  if (importHas(raw, 'delai_expedition')) set.shippingDelayText = importStr(raw.delai_expedition);
  if (importHas(raw, 'resume')) set.shortDescription = importStr(raw.resume);
  if (importHas(raw, 'description')) set.description = importStr(raw.description);
  if (importHas(raw, 'inclus')) set.inclusions = importStrArray(raw.inclus);
  if (importHas(raw, 'non_inclus')) set.exclusions = importStrArray(raw.non_inclus);
  if (importHas(raw, 'points_techniques')) set.keyPoints = importStrArray(raw.points_techniques);

  if (importHas(raw, 'blocs_information')) {
    const resolved = resolveImportInfoBlocks(raw.blocs_information, ctx.infoBlockBySlug);
    set.infoBlockIds = resolved.ids;
    if (resolved.unknown.length) warnings.push(`Bloc(s) d'information inconnu(s) ignoré(s) : ${resolved.unknown.join(', ')}.`);
  }

  if (importHas(raw, 'slug')) {
    const slug = slugify(importStr(raw.slug));
    if (!slug) {
      errors.push('« slug » présent mais vide/invalide.');
    } else {
      const owner = ctx.existingSlugById.get(slug);
      if ((owner && owner !== String(existing._id)) || ctx.batchSlugs.has(slug)) {
        errors.push(`Slug déjà utilisé : « ${slug} ».`);
      } else {
        set.slug = slug;
      }
    }
  }

  if (importHas(raw, 'classe_expedition')) {
    const sn = importStr(raw.classe_expedition);
    if (!sn) {
      set.shippingClassId = null; // vide explicite → détache la classe
    } else {
      const id = ctx.shippingByName.get(sn.toLowerCase());
      if (!id) errors.push(`Classe d'expédition inconnue : « ${sn} ».`);
      else set.shippingClassId = id;
    }
  }

  if (importHas(raw, 'consigne')) {
    const cr = (raw.consigne && typeof raw.consigne === 'object') ? raw.consigne : {};
    const enabled = cr.active === true;
    let amt = 0;
    if (enabled) {
      const a = parseImportPriceCents(cr.montant);
      if (a === null) errors.push('consigne.montant invalide alors que la consigne est active.');
      else amt = a;
    }
    const delay = clampInt(cr.delai_jours != null ? cr.delai_jours : 30, { min: 0, max: 3650, fallback: 30 });
    set.consigne = {
      enabled: enabled && amt > 0,
      amountCents: amt,
      delayDays: delay,
      chargeUpfront: cr.encaissee === true,
    };
  }

  // Garantie → warranty.* + badge garantie (dot-notation : ne touche pas aux
  // autres sous-champs de warranty/badges).
  const existingWm = importNonNegInt(existing.warranty && existing.warranty.months, 0);
  if (importHas(raw, 'garantie_mois')) {
    const m = importNonNegInt(raw.garantie_mois, 0);
    set['warranty.months'] = m;
    set['badges.topLeft'] = m > 0
      ? `Garantie ${m} mois`
      : (importHas(raw, 'garantie_detail') ? importStr(raw.garantie_detail).slice(0, 40) : '');
  }
  if (importHas(raw, 'garantie_detail')) {
    set['warranty.text'] = importStr(raw.garantie_detail);
    if (!importHas(raw, 'garantie_mois')) {
      set['badges.topLeft'] = existingWm > 0
        ? `Garantie ${existingWm} mois`
        : importStr(raw.garantie_detail).slice(0, 40);
    }
  }

  if (importHas(raw, 'badges')) set['badges.cards'] = importStrArray(raw.badges).slice(0, 4);
  if (importHas(raw, 'etat_affiche')) set['badges.condition'] = importStr(raw.etat_affiche);

  // Specs Type/Programmation : fusion dans les specs existantes (sans perdre
  // d'éventuelles autres specs).
  if (importHas(raw, 'type') || importHas(raw, 'programmation')) {
    const specs = Array.isArray(existing.specs)
      ? existing.specs.map((s) => ({ label: importStr(s.label), value: importStr(s.value) }))
      : [];
    if (importHas(raw, 'type')) upsertSpecPair(specs, 'type', 'Type', importStr(raw.type));
    if (importHas(raw, 'programmation')) upsertSpecPair(specs, 'programmation', 'Programmation', importStr(raw.programmation));
    set.specs = specs;
  }

  if (importHas(raw, 'compatibilites')) {
    if (!Array.isArray(raw.compatibilites)) {
      errors.push('« compatibilites » doit être un tableau.');
    } else {
      set.compatibility = raw.compatibilites
        .map((c) => ({
          make: importStr(c && c.marque),
          model: importStr(c && c.modele),
          years: importStr(c && c.annees),
          engine: importStr(c && c.motorisation),
          kw: importNonNegInt(c && c.kw, 0),
          ch: importNonNegInt(c && c.ch, 0),
        }))
        .filter((c) => c.make || c.model || c.years || c.engine);
    }
  }
  if (importHas(raw, 'faq')) {
    if (!Array.isArray(raw.faq)) {
      errors.push('« faq » doit être un tableau.');
    } else {
      set.faqs = raw.faq
        .map((f) => ({ question: importStr(f && f.question), answer: importStr(f && f.reponse) }))
        .filter((f) => f.question && f.answer);
    }
  }
  if (importHas(raw, 'etapes_reconditionnement')) {
    if (!Array.isArray(raw.etapes_reconditionnement)) {
      errors.push('« etapes_reconditionnement » doit être un tableau.');
    } else {
      set.reconditioningSteps = raw.etapes_reconditionnement
        .map((s) => ({ title: importStr(s && s.type), description: importStr(s && s.description) }))
        .filter((s) => s.title || s.description);
    }
  }

  if (importHas(raw, 'meta_title')) {
    const mt = importStr(raw.meta_title);
    if (mt && (mt.length < 50 || mt.length > 60)) {
      errors.push(`meta_title hors plage 50–60 caractères (actuel : ${mt.length}).`);
    } else {
      set['seo.metaTitle'] = mt;
    }
  }
  if (importHas(raw, 'meta_description')) {
    const md = importStr(raw.meta_description);
    if (md && (md.length < 140 || md.length > 160)) {
      warnings.push(`meta_description hors plage conseillée 140–160 caractères (actuel : ${md.length}).`);
    }
    set['seo.metaDescription'] = md;
  }

  // Statut → isPublished. Garde-fou publication évalué sur la fiche FUSIONNÉE
  // (existant + patch). Les images existantes comptent (on n'y touche pas).
  if (importHas(raw, 'statut')) {
    const st = importStr(raw.statut).toLowerCase();
    if (st === 'brouillon') {
      set.isPublished = false;
    } else if (st === 'publie') {
      const mType = set.specs
        ? (set.specs.find((s) => importStr(s.label).toLowerCase() === 'type') || {}).value
        : ((Array.isArray(existing.specs) ? existing.specs.find((s) => importStr(s.label).toLowerCase() === 'type') : null) || {}).value;
      const mEtat = importHas(raw, 'etat_affiche') ? set['badges.condition'] : (existing.badges && existing.badges.condition);
      const mResume = importHas(raw, 'resume') ? set.shortDescription : existing.shortDescription;
      const mDesc = importHas(raw, 'description') ? set.description : existing.description;
      // Les images fournies dans CE POST (téléchargées après ce build) comptent
      // pour le garde-fou publication, comme en création.
      const willImport = importHas(raw, 'images') && Array.isArray(raw.images) && raw.images.some((u) => importStr(u));
      const hasImage = !!(willImport || importStr(existing.imageUrl) || (Array.isArray(existing.galleryUrls) && existing.galleryUrls.some((u) => importStr(u))));
      const missing = [];
      if (!importStr(mType)) missing.push('type');
      if (!importStr(mEtat)) missing.push('etat_affiche');
      if (!importStr(mResume)) missing.push('resume');
      if (!importStr(mDesc)) missing.push('description');
      if (!hasImage) missing.push('image');
      if (missing.length) {
        set.isPublished = false;
        warnings.push(`Publication refusée (manque : ${missing.join(', ')}) → reste en brouillon.`);
      } else {
        set.isPublished = true;
      }
    }
    // statut inconnu → on ne change pas isPublished
  }

  // IMAGES : téléchargées et appliquées dans la boucle d'import (asynchrone),
  // cf. postAdminImportProducts (champ `images` + `images_mode`).

  const optionsMaj = importOptionsAjouter(raw, ctx, existing.options, errors);
  if (optionsMaj) {
    set.options = optionsMaj;
    set.optionTemplateIds = extractProductOptionTemplateObjectIds(optionsMaj);
  }

  return { errors, warnings, set };
}

async function postAdminImportProducts(req, res) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.status(503).json({ ok: false, error: 'Base de données indisponible.' });

    const body = req.body;
    const items = Array.isArray(body)
      ? body
      : (body && Array.isArray(body.produits))
        ? body.produits
        : (body && Array.isArray(body.products))
          ? body.products
          : null;

    if (!items) {
      return res.status(400).json({ ok: false, error: 'Corps attendu : un tableau de produits, ou { "produits": [ ... ] }.' });
    }
    if (!items.length) {
      return res.status(400).json({ ok: false, error: 'Aucun produit à importer.' });
    }
    if (items.length > 500) {
      return res.status(413).json({ ok: false, error: 'Trop de produits en un seul lot (max 500). Découpez l\'import.' });
    }

    const categoryDocs = await Category.find({}).select('name').lean();
    const categoryNames = new Set(categoryDocs.map((c) => importStr(c.name).toLowerCase()).filter(Boolean));
    const shippingDocs = await ShippingClass.find({}).select('_id name').lean();
    const shippingByName = new Map(shippingDocs.map((c) => [importStr(c.name).toLowerCase(), c._id]));
    const slugDocs = await Product.find({}).select('slug').lean();
    const existingSlugById = new Map(
      slugDocs.map((p) => [importStr(p.slug), String(p._id)]).filter(([s]) => s)
    );
    const infoBlockDocs = await InfoBlock.find({}).select('_id slug').lean();
    const infoBlockBySlug = new Map(infoBlockDocs.map((b) => [importStr(b.slug).toLowerCase(), b._id]));

    const optionTemplateDocs = await ProductOptionTemplate.find({}).lean();
    const optionTemplatesByKey = new Map(
      optionTemplateDocs.map((t) => [importStr(t.key), t]).filter(([k]) => k)
    );

    const ctx = { categoryNames, shippingByName, existingSlugById, infoBlockBySlug, optionTemplatesByKey, batchSlugs: new Set() };

    /* Politique d'indexation (plan de reprise SEO du 14/09/2026, action A5.7,
       décision 3) : un lot de plus de 3 fiches, c'est un catalogue fournisseur
       importé en masse — ce qui a fait déclasser le site. Quand « products » est
       active, les fiches CRÉÉES par ce lot naissent hors de Google (en vente,
       dans le catalogue et le flux Merchant) ; Killian les y remet une à une
       depuis la fiche. Une fiche seule et le formulaire ne sont pas visés, et
       une mise à jour par SKU ne touche pas à l'indexation. */
    const lotHorsIndex = items.length > seoIndexPolicy.SEUIL_IMPORT_LOT && seoIndexPolicy.familleActive('products');

    const results = [];
    let created = 0;
    let updated = 0;
    let failed = 0;
    let drafts = 0;
    let published = 0;

    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        failed++;
        results.push({ index: i, nom: '', status: 'error', errors: ['Entrée invalide : un objet JSON est attendu.'], warnings: [] });
        continue;
      }
      const nom = importStr(raw.nom);
      const sku = importStr(raw.sku);

      // Mise à jour par SKU si un produit existant porte ce SKU.
      const existing = sku ? await Product.findOne({ sku }).lean() : null;

      if (existing) {
        const { errors, warnings, set } = buildImportUpdate(raw, ctx, existing);
        if (errors.length) {
          failed++;
          results.push({ index: i, nom: nom || importStr(existing.name), sku, status: 'error', errors, warnings });
          continue;
        }

        // Images : téléchargées côté serveur → GridFS, appliquées selon images_mode
        // ('replace' par défaut, 'append' pour ajouter à la galerie existante).
        if (importHas(raw, 'images') && Array.isArray(raw.images)) {
          const mode = importStr(raw.images_mode).toLowerCase() === 'append' ? 'append' : 'replace';
          const dl = await importImages.downloadImportImages(raw.images, { label: nom || importStr(existing.name), sku });
          if (dl.warnings.length) warnings.push(...dl.warnings);
          if (mode === 'append') {
            set.galleryUrls = [
              ...(Array.isArray(existing.galleryUrls) ? existing.galleryUrls : []),
              ...dl.galleryUrls,
            ];
            set.galleryTypes = [
              ...(Array.isArray(existing.galleryTypes) ? existing.galleryTypes : []),
              ...dl.galleryTypes,
            ];
            if (!importStr(existing.imageUrl) && dl.imageUrl) set.imageUrl = dl.imageUrl;
          } else {
            set.imageUrl = dl.imageUrl;
            set.galleryUrls = dl.galleryUrls;
            set.galleryTypes = dl.galleryTypes;
          }
        }

        try {
          if (Object.keys(set).length > 0) {
            await Product.updateOne({ _id: existing._id }, { $set: set });
            // garde la map des slugs cohérente si le slug a changé
            if (set.slug) existingSlugById.set(set.slug, String(existing._id));
          }
          updated++;
          // Statut RAPPORTÉ : si le POST n'a pas envoyé `statut`, on ne l'a pas
          // touché → on rapporte l'état réel de façon STRICTE (publié seulement si
          // isPublished === true). Un import de correction sur une fiche non
          // strictement publiée rapporte « brouillon » et ne prétend jamais avoir
          // mis en ligne (cf. bug : défaut modèle isPublished=true rend « publie »
          // toute fiche dont le flag est absent).
          const isPub = (typeof set.isPublished === 'boolean')
            ? set.isPublished
            : existing.isPublished === true;
          results.push({
            index: i,
            nom: nom || importStr(existing.name),
            sku,
            status: 'updated',
            statut: isPub ? 'publie' : 'brouillon',
            slug: set.slug || importStr(existing.slug),
            id: String(existing._id),
            fields: normalizeImportFields(Object.keys(set)),
            warnings,
          });
        } catch (e) {
          failed++;
          results.push({
            index: i,
            nom: nom || importStr(existing.name),
            sku,
            status: 'error',
            errors: ['Échec de mise à jour en base : ' + (e && e.message ? e.message : 'erreur inconnue') + '.'],
            warnings,
          });
        }
        continue;
      }

      // Sinon : création (comportement existant).
      const { errors, warnings, createData, statut } = mapAndValidateImportProduct(raw, ctx);

      if (!createData || errors.length) {
        failed++;
        results.push({ index: i, nom, sku, status: 'error', errors, warnings });
        continue;
      }

      // Images : téléchargées côté serveur → GridFS (remplacent d'éventuelles URLs brutes).
      const importFieldsApplied = [];
      if (importHas(raw, 'images') && Array.isArray(raw.images)) {
        const dl = await importImages.downloadImportImages(raw.images, { label: nom, sku });
        if (dl.warnings.length) warnings.push(...dl.warnings);
        createData.imageUrl = dl.imageUrl;
        createData.galleryUrls = dl.galleryUrls;
        createData.galleryTypes = dl.galleryTypes;
        importFieldsApplied.push('images');
      }
      if (importHas(raw, 'stock')) importFieldsApplied.push('stockQty');
      if (lotHorsIndex) {
        createData.seo = { ...(createData.seo || {}), indexOverride: 'noindex' };
        warnings.push('Import en lot : fiche créée hors de Google (noindex). À remettre dans Google depuis la fiche (Indexation Google).');
      }

      try {
        const doc = await Product.create(createData);
        created++;
        if (createData.isPublished) published++;
        else drafts++;
        // réserve le slug pour le reste du lot
        existingSlugById.set(createData.slug, String(doc._id));
        results.push({
          index: i,
          nom,
          sku,
          status: 'created',
          statut,
          slug: createData.slug,
          id: String(doc._id),
          fields: importFieldsApplied,
          ...(lotHorsIndex ? { indexation: 'noindex' } : {}),
          warnings,
        });
      } catch (e) {
        failed++;
        ctx.batchSlugs.delete(createData.slug); // libère le slug réservé
        results.push({
          index: i,
          nom,
          sku,
          status: 'error',
          errors: ['Échec d\'écriture en base : ' + (e && e.message ? e.message : 'erreur inconnue') + '.'],
          warnings,
        });
      }
    }

    return res.json({
      ok: true,
      summary: { total: items.length, created, updated, failed, brouillons: drafts, publies: published },
      results,
    });
  } catch (err) {
    console.error('[admin] postAdminImportProducts failed:', err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur pendant l\'import.' });
  }
}

// Construit la représentation JSON d'import d'un produit (pour servir de modèle).
function buildProductExportJson(p) {
  const euros = (cents) => (Number.isFinite(cents) ? Math.round(cents) / 100 : 0);
  const specByLabel = (label) => {
    const s = Array.isArray(p.specs)
      ? p.specs.find((x) => x && importStr(x.label).toLowerCase() === label)
      : null;
    return s ? importStr(s.value) : '';
  };
  const consigne = p.consigne || {};
  const warranty = p.warranty || {};
  const badges = p.badges || {};
  const seo = p.seo || {};

  return {
    nom: importStr(p.name),
    prix_ttc: euros(p.priceCents),
    tva_recuperable: p.vatRecoverable === true,
    categorie: importStr(p.category),
    marque: importStr(p.brand),
    sku: importStr(p.sku),
    slug: importStr(p.slug),
    code_moteur: importStr(p.engineCode),
    references_compatibles: Array.isArray(p.compatibleReferences) ? p.compatibleReferences.map(importStr).filter(Boolean) : [],
    consigne: {
      active: consigne.enabled === true,
      encaissee: consigne.chargeUpfront === true,
      montant: euros(consigne.amountCents),
      delai_jours: importNonNegInt(consigne.delayDays, 30),
    },
    inclus: Array.isArray(p.inclusions) ? p.inclusions.map(importStr).filter(Boolean) : [],
    non_inclus: Array.isArray(p.exclusions) ? p.exclusions.map(importStr).filter(Boolean) : [],
    points_techniques: Array.isArray(p.keyPoints) ? p.keyPoints.map(importStr).filter(Boolean) : [],
    garantie_mois: importNonNegInt(warranty.months, 0),
    garantie_detail: importStr(warranty.text),
    badges: (Array.isArray(badges.cards) ? badges.cards.map(importStr) : []).slice(0, 4),
    delai_expedition: importStr(p.shippingDelayText),
    classe_expedition: '', // renseigné par le handler si une classe est liée
    type: specByLabel('type'),
    programmation: specByLabel('programmation'),
    etat_affiche: importStr(badges.condition),
    resume: importStr(p.shortDescription),
    description: importStr(p.description),
    compatibilites: Array.isArray(p.compatibility)
      ? p.compatibility.map((c) => ({
          marque: importStr(c.make),
          modele: importStr(c.model),
          annees: importStr(c.years),
          motorisation: importStr(c.engine),
          kw: importNonNegInt(c.kw, 0),
          ch: importNonNegInt(c.ch, 0),
        }))
      : [],
    faq: Array.isArray(p.faqs)
      ? p.faqs.map((f) => ({ question: importStr(f.question), reponse: importStr(f.answer) }))
      : [],
    etapes_reconditionnement: Array.isArray(p.reconditioningSteps)
      ? p.reconditioningSteps.map((s) => ({ type: importStr(s.title), description: importStr(s.description) }))
      : [],
    meta_title: importStr(seo.metaTitle),
    meta_description: importStr(seo.metaDescription),
    blocs_information: [], // renseigné (slugs) par le handler d'export
    statut: p.isPublished === false ? 'brouillon' : 'publie',
  };
}

async function getAdminExportProduct(req, res) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.status(503).json({ ok: false, error: 'Base de données indisponible.' });

    const { productId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ ok: false, error: 'Identifiant produit invalide.' });
    }

    const p = await Product.findById(productId).lean();
    if (!p) return res.status(404).json({ ok: false, error: 'Produit introuvable.' });

    const json = buildProductExportJson(p);
    if (p.shippingClassId) {
      const sc = await ShippingClass.findById(p.shippingClassId).select('name').lean();
      if (sc) json.classe_expedition = importStr(sc.name);
    }
    if (Array.isArray(p.infoBlockIds) && p.infoBlockIds.length) {
      const blocks = await InfoBlock.find({ _id: { $in: p.infoBlockIds } }).select('_id slug').lean();
      const bySlugId = new Map(blocks.map((b) => [String(b._id), b.slug]));
      json.blocs_information = p.infoBlockIds.map((id) => bySlugId.get(String(id))).filter(Boolean);
    }

    const filename = `produit-${importStr(p.slug) || String(p._id)}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(JSON.stringify(json, null, 2));
  } catch (err) {
    console.error('[admin] getAdminExportProduct failed:', err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur pendant l\'export.' });
  }
}

/* =========================================================================
 * BLOCS D'INFORMATION RÉUTILISABLES (bibliothèque + CRUD)
 * Mêmes principes que la bibliothèque d'options. Voir models/InfoBlock.js.
 * ========================================================================= */

const INFO_BLOCK_POSITIONS = InfoBlock.POSITIONS;
const INFO_BLOCK_POSITION_LABELS = {
  description_end: 'Fin de description',
  after_inclusions: 'Après « pièces incluses / non incluses »',
  dedicated_tab: 'Onglet dédié (« Bon à savoir »)',
};
const INFO_BLOCK_POSITION_OPTIONS = INFO_BLOCK_POSITIONS.map((v) => ({
  value: v,
  label: INFO_BLOCK_POSITION_LABELS[v],
}));

function parseInfoBlockPayload(body) {
  const title = getTrimmedString(body && body.title);
  if (!title) return { ok: false, error: 'Le titre du bloc est obligatoire.' };
  let slug = slugify(getTrimmedString(body && body.slug) || title);
  if (!slug) slug = 'bloc';
  const content = typeof (body && body.content) === 'string' ? body.content.trim() : '';
  let position = getTrimmedString(body && body.position);
  if (!INFO_BLOCK_POSITIONS.includes(position)) position = 'description_end';
  const autoCategories = String((body && body.autoCategories) || '')
    .split(/[\n,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const sortOrder = clampInt(body && body.sortOrder, { min: 0, max: 9999, fallback: 0 });
  return { ok: true, data: { title, slug, content, position, autoCategories, sortOrder } };
}

async function listInfoBlocks({ includeInactive = true } = {}) {
  const query = includeInactive ? {} : { isActive: true };
  const blocks = await InfoBlock.find(query).sort({ sortOrder: 1, title: 1 }).lean();
  return blocks.map((b) => ({
    id: String(b._id),
    title: b.title || '',
    slug: b.slug || '',
    content: b.content || '',
    position: b.position || 'description_end',
    positionLabel: INFO_BLOCK_POSITION_LABELS[b.position] || INFO_BLOCK_POSITION_LABELS.description_end,
    autoCategories: Array.isArray(b.autoCategories) ? b.autoCategories : [],
    autoCategoriesText: Array.isArray(b.autoCategories) ? b.autoCategories.join(', ') : '',
    isActive: b.isActive !== false,
    sortOrder: Number.isFinite(b.sortOrder) ? b.sortOrder : 0,
  }));
}

// Résout une liste d'ids (form / import) en ObjectIds valides ET existants,
// dans l'ordre fourni, sans doublon.
async function resolveInfoBlockIds(rawIds) {
  let arr = [];
  if (Array.isArray(rawIds)) arr = rawIds;
  else if (typeof rawIds === 'string' && rawIds.trim()) arr = [rawIds];
  const valid = arr.map((x) => String(x || '').trim()).filter((x) => mongoose.Types.ObjectId.isValid(x));
  if (!valid.length) return [];
  const found = await InfoBlock.find({ _id: { $in: valid } }).select('_id').lean();
  const foundSet = new Set(found.map((b) => String(b._id)));
  const seen = new Set();
  const out = [];
  for (const id of valid) {
    if (foundSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(new mongoose.Types.ObjectId(id));
    }
  }
  return out;
}

// Résout des SLUGS de blocs (import JSON) en ObjectIds, dans l'ordre fourni.
async function resolveInfoBlockIdsFromSlugs(rawSlugs) {
  let arr = [];
  if (Array.isArray(rawSlugs)) arr = rawSlugs;
  else if (typeof rawSlugs === 'string' && rawSlugs.trim()) arr = [rawSlugs];
  const slugs = arr.map((s) => slugify(String(s || ''))).filter(Boolean);
  if (!slugs.length) return { ids: [], unknown: [] };
  const found = await InfoBlock.find({ slug: { $in: slugs } }).select('_id slug').lean();
  const bySlug = new Map(found.map((b) => [b.slug, b._id]));
  const seen = new Set();
  const ids = [];
  const unknown = [];
  for (const s of slugs) {
    if (bySlug.has(s)) {
      if (!seen.has(s)) { seen.add(s); ids.push(bySlug.get(s)); }
    } else if (!unknown.includes(s)) {
      unknown.push(s);
    }
  }
  return { ids, unknown };
}

// Pré-sélection par catégorie : blocs dont une autoCategory est contenue dans
// la catégorie du produit (insensible à la casse).
function defaultInfoBlockIdsForCategory(category, blocks) {
  const cat = String(category || '').toLowerCase();
  if (!cat) return [];
  return (blocks || [])
    .filter((b) => b.isActive && Array.isArray(b.autoCategories) && b.autoCategories.some((kw) => kw && cat.includes(kw)))
    .map((b) => b.id);
}

async function getAdminInfoBlocksPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const successMessage = req.session.adminInfoBlockSuccess || null;
    const errorMessage = req.session.adminInfoBlockError || null;
    delete req.session.adminInfoBlockSuccess;
    delete req.session.adminInfoBlockError;

    if (!dbConnected) {
      return res.render('admin/info-blocks', {
        title: "Admin - Blocs d'information",
        dbConnected,
        successMessage: null,
        errorMessage: "La base de données n'est pas disponible.",
        blocks: [],
        positions: INFO_BLOCK_POSITION_OPTIONS,
      });
    }

    const blocks = await listInfoBlocks({ includeInactive: true });
    return res.render('admin/info-blocks', {
      title: "Admin - Blocs d'information",
      dbConnected,
      successMessage,
      errorMessage,
      blocks,
      positions: INFO_BLOCK_POSITION_OPTIONS,
    });
  } catch (err) {
    return next(err);
  }
}

async function postAdminCreateInfoBlock(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminInfoBlockError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/catalogue/blocs');
    }
    const parsed = parseInfoBlockPayload(req.body);
    if (!parsed.ok) {
      req.session.adminInfoBlockError = parsed.error || 'Bloc invalide.';
      return res.redirect('/admin/catalogue/blocs');
    }
    try {
      const count = await InfoBlock.countDocuments({});
      await InfoBlock.create({
        ...parsed.data,
        sortOrder: parsed.data.sortOrder || count,
        isActive: true,
      });
      req.session.adminInfoBlockSuccess = "Bloc d'information créé.";
    } catch (e) {
      req.session.adminInfoBlockError = (e && e.code === 11000)
        ? 'Un bloc existe déjà avec ce slug.'
        : 'Création du bloc impossible.';
    }
    return res.redirect('/admin/catalogue/blocs');
  } catch (err) {
    return next(err);
  }
}

async function postAdminUpdateInfoBlock(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) {
      req.session.adminInfoBlockError = "La base de données n'est pas disponible.";
      return res.redirect('/admin/catalogue/blocs');
    }
    const { blockId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(blockId)) {
      req.session.adminInfoBlockError = 'Bloc introuvable.';
      return res.redirect('/admin/catalogue/blocs');
    }
    const existing = await InfoBlock.findById(blockId).select('_id').lean();
    if (!existing) {
      req.session.adminInfoBlockError = 'Bloc introuvable.';
      return res.redirect('/admin/catalogue/blocs');
    }
    const parsed = parseInfoBlockPayload(req.body);
    if (!parsed.ok) {
      req.session.adminInfoBlockError = parsed.error || 'Bloc invalide.';
      return res.redirect('/admin/catalogue/blocs');
    }
    try {
      await InfoBlock.findByIdAndUpdate(blockId, { $set: parsed.data });
      req.session.adminInfoBlockSuccess = 'Bloc mis à jour.';
    } catch (e) {
      req.session.adminInfoBlockError = (e && e.code === 11000)
        ? 'Un autre bloc utilise déjà ce slug.'
        : 'Mise à jour du bloc impossible.';
    }
    return res.redirect('/admin/catalogue/blocs');
  } catch (err) {
    return next(err);
  }
}

async function postAdminToggleInfoBlock(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/catalogue/blocs');
    const { blockId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(blockId)) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false });
      return res.redirect('/admin/catalogue/blocs');
    }
    const b = await InfoBlock.findById(blockId).select('isActive').lean();
    if (b) await InfoBlock.findByIdAndUpdate(blockId, { $set: { isActive: !(b.isActive !== false) } });
    if (wantsJsonResponse(req)) return res.json({ ok: true });
    return res.redirect('/admin/catalogue/blocs');
  } catch (err) {
    return next(err);
  }
}

async function postAdminDeleteInfoBlock(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.redirect('/admin/catalogue/blocs');
    const { blockId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(blockId)) {
      if (wantsJsonResponse(req)) return res.status(400).json({ ok: false });
      return res.redirect('/admin/catalogue/blocs');
    }
    await InfoBlock.findByIdAndDelete(blockId);
    // Détache le bloc supprimé de toutes les fiches (pas de référence orpheline).
    await Product.updateMany({ infoBlockIds: blockId }, { $pull: { infoBlockIds: blockId } });
    if (wantsJsonResponse(req)) return res.json({ ok: true });
    req.session.adminInfoBlockSuccess = 'Bloc supprimé.';
    return res.redirect('/admin/catalogue/blocs');
  } catch (err) {
    return next(err);
  }
}

/* =========================================================================
 * MODIFICATION EN MASSE DES PRODUITS (catalogue)
 * POST /admin/catalogue/modifier-multi — applique un changement (statut, stock,
 * quantité, prix, TVA, catégorie) à une sélection de produits. Réponse JSON.
 * ========================================================================= */
async function postAdminBulkUpdateProducts(req, res) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    if (!dbConnected) return res.status(503).json({ ok: false, error: 'Base de données indisponible.' });

    const ids = parseAdminSelectedIds(req.body && (req.body.productIds || req.body.ids));
    const validIds = ids
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    if (!validIds.length) return res.status(400).json({ ok: false, error: 'Aucun produit sélectionné.' });

    const field = getTrimmedString(req.body && req.body.field);
    const value = req.body && req.body.value;
    const filter = { _id: { $in: validIds } };
    let update = null;
    let pipeline = null;
    let label = '';

    switch (field) {
      case 'status': {
        const pub = String(value) === 'publie';
        update = { $set: { isPublished: pub } };
        label = pub ? 'Publié (en ligne)' : 'Brouillon';
        break;
      }
      case 'stock': {
        const inStock = String(value) === 'in';
        update = { $set: { inStock } };
        label = inStock ? 'En stock' : 'Hors stock';
        break;
      }
      case 'quantity': {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
          return res.status(400).json({ ok: false, error: 'Quantité invalide (entier ≥ 0).' });
        }
        update = { $set: { stockQty: n, inStock: n > 0 } };
        label = 'Quantité = ' + n;
        break;
      }
      case 'vat': {
        const on = String(value) === 'on';
        update = { $set: { vatRecoverable: on } };
        label = on ? 'TVA récupérable' : 'TVA non récupérable';
        break;
      }
      case 'category': {
        const cat = getTrimmedString(value);
        if (!cat) return res.status(400).json({ ok: false, error: 'Catégorie manquante.' });
        update = { $set: { category: cat } };
        label = 'Catégorie : ' + cat;
        break;
      }
      case 'price': {
        const mode = getTrimmedString(req.body && req.body.mode) || 'set';
        const amount = Number(String(value == null ? '' : value).replace(',', '.'));
        if (!Number.isFinite(amount) || amount < 0) {
          return res.status(400).json({ ok: false, error: 'Valeur de prix invalide.' });
        }
        if (mode === 'set') {
          update = { $set: { priceCents: Math.round(amount * 100) } };
          label = 'Prix = ' + amount.toFixed(2) + ' €';
        } else if (mode === 'inc_pct' || mode === 'dec_pct') {
          if (mode === 'dec_pct' && amount > 100) {
            return res.status(400).json({ ok: false, error: 'Une baisse de plus de 100 % est impossible.' });
          }
          const factor = mode === 'inc_pct' ? (1 + amount / 100) : (1 - amount / 100);
          pipeline = [{ $set: { priceCents: { $round: [{ $multiply: ['$priceCents', factor] }, 0] } } }];
          label = (mode === 'inc_pct' ? '+' : '−') + amount + ' %';
        } else if (mode === 'inc_eur' || mode === 'dec_eur') {
          const cents = Math.round(amount * 100);
          const expr = mode === 'inc_eur'
            ? { $add: ['$priceCents', cents] }
            : { $max: [0, { $subtract: ['$priceCents', cents] }] };
          pipeline = [{ $set: { priceCents: expr } }];
          label = (mode === 'inc_eur' ? '+' : '−') + amount.toFixed(2) + ' €';
        } else {
          return res.status(400).json({ ok: false, error: 'Mode de prix inconnu.' });
        }
        break;
      }
      default:
        return res.status(400).json({ ok: false, error: 'Champ non pris en charge.' });
    }

    const result = pipeline
      ? await Product.updateMany(filter, pipeline)
      : await Product.updateMany(filter, update);
    const modified = (result && (result.modifiedCount != null ? result.modifiedCount : result.nModified)) || 0;

    return res.json({
      ok: true,
      modified,
      matched: validIds.length,
      field,
      label,
      message: `${modified} produit(s) modifié(s) — ${label}.`,
    });
  } catch (err) {
    console.error('[admin] postAdminBulkUpdateProducts failed:', err);
    return res.status(500).json({ ok: false, error: 'Erreur serveur pendant la modification en masse.' });
  }
}

/* Synchronise MAINTENANT les statuts d'expédition depuis Jumingo (manuel).
 * Pratique pour nettoyer le backlog tout de suite ou tester, sans attendre le
 * cron. Force l'exécution (bypass JUMINGO_SYNC_ENABLED) mais exige la clé API. */
async function postAdminSyncShipmentTracking(req, res) {
  try {
    const { syncShipmentTracking } = require('../jobs/syncShipmentTracking');
    const r = await syncShipmentTracking({ force: true, limit: 200 });
    if (r && r.skipped) {
      req.session.adminOrderError = "Synchro Jumingo impossible : clé API absente (définir JUMINGO_API_KEY sur Render).";
    } else {
      req.session.adminOrderSuccess = `Suivis Jumingo synchronisés : ${r.toShipped} marquée(s) expédiée(s), ${r.toDelivered} livrée(s), ${r.revertedToLabel} remise(s) en « Étiquette créée » (${r.scanned} scannées).`;
    }
  } catch (err) {
    console.error('[admin] postAdminSyncShipmentTracking failed:', err && err.message);
    req.session.adminOrderError = "Erreur pendant la synchro des suivis Jumingo.";
  }
  if (wantsJsonResponse(req)) return res.json({ ok: true });
  return res.redirect('/admin/commandes' + (req.body && req.body.returnTo ? '' : ''));
}

/* DEBUG (admin) : affiche la réponse BRUTE de Jumingo pour un n° de suivi, afin
 * de valider/corriger le parsing. Usage : /admin/commandes/jumingo-debug?tracking=XXXX
 * Ne révèle JAMAIS la clé API (juste la réponse de l'API). */
async function getAdminJumingoDebug(req, res) {
  try {
    const jumingo = require('../services/jumingo');
    if (!jumingo.isEnabled()) return res.json({ error: 'JUMINGO_API_KEY absente côté serveur (Render).' });

    // ── DEBUG ACHAT : ?buyOrderId=<id> → rejoue brouillon + tarifs + attach du
    // moins cher + POST /orders, et dumpe les réponses BRUTES de attach et orders
    // (crée une commande Jumingo EN ATTENTE de paiement — aucun débit). ──
    const buyOrderId = String((req.query && req.query.buyOrderId) || '').trim();
    if (buyOrderId) {
      if (!jumingo.labelsEnabled()) return res.json({ error: 'JUMINGO_LABELS_ENABLED != true' });
      if (!mongoose.Types.ObjectId.isValid(buyOrderId)) return res.json({ error: 'orderId invalide' });
      const order = await Order.findById(buyOrderId).select('number shippingAddress userId totalCents').lean();
      if (!order) return res.json({ error: 'commande introuvable' });
      const user = order.userId ? await User.findById(order.userId).select('email').lean() : null;
      const toAddress = jumingo.buildToAddress(order.shippingAddress, (user && user.email) || '');
      const draft = await jumingo.createDraftShipment({ fromAddress: jumingo.senderJumingoAddress(), toAddress, email: (user && user.email) || '', weightKg: 10, length: 30, width: 30, height: 30, contentDescription: 'Pièce auto', valueAmount: Math.round((order.totalCents || 10000) / 100), reference: order.number });
      if (!draft.ok) return res.json({ step: 'createDraft', error: draft.error });
      const rates = await jumingo.getShipmentRates({ shipmentId: draft.shipmentId, pickupDate: new Date(Date.now() + 86400000).toISOString().slice(0, 19) + 'Z', deliveryDate: new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 19) + 'Z' });
      if (!rates.ok || !rates.rates.length) return res.json({ step: 'rates', error: rates.error || 'aucun tarif', rates: rates.rates });
      const chosen = rates.rates[0];
      // Essai PATCH (partiel) pour attacher le tarif sans écraser le brouillon.
      const attachRaw = await jumingo._internal.apiSend('PATCH', '/shipments/' + encodeURIComponent(draft.shipmentId), { rate: { shipper_tariff_id: String(chosen.tariffId), shipping_type: chosen.shippingType } });
      const after = await jumingo._internal.apiGet('/shipments/' + encodeURIComponent(draft.shipmentId));
      const ab = after.body || {};
      // Probe des codes de paiement : on rapporte le statut/violation de chacun.
      const methodsToTry = ['', 'paypal', 'creditcard', 'kreditkarte', 'sofort', 'vorkasse', 'guthaben', 'lastschrift', 'rechnung', 'bill', 'invoice'];
      const methodResults = [];
      for (const m of methodsToTry) {
        const payload = { shipmentIds: [draft.shipmentId] };
        if (m) payload.method = m;
        const r2 = await jumingo._internal.apiSend('POST', '/orders', payload);
        const viol = r2.body && r2.body.violations ? r2.body.violations.map((v) => v.propertyPath + ': ' + v.message).join(' | ') : '';
        methodResults.push({ method: m || '(omis)', status: r2.httpStatus, ok: r2.ok, returnUrl: (r2.body && (r2.body.returnUrl || r2.body.url)) || '', orderNumber: (r2.body && r2.body.orderNumber) || '', error: viol || (r2.body && r2.body.detail) || '' });
        if (r2.ok && r2.body && (r2.body.returnUrl || r2.body.orderNumber)) break; // 1ʳᵉ qui marche → on arrête
      }
      return res.json({
        chosenTariff: chosen,
        attach_PATCH: { httpStatus: attachRaw.httpStatus, body: attachRaw.body != null ? attachRaw.body : (attachRaw.rawText || '').slice(0, 1500) },
        shipmentAfterAttach: { status: ab.status, rate: ab.rate ? 'OK' : null, email: ab.details && ab.details.email, packages: (ab.packages || []).length, importMessages: ab.import_messages_text || ab.import_messages },
        paymentMethods: methodResults,
      });
    }

    // ── DEBUG TARIFS : ?ratesOrderId=<id commande> → crée un brouillon + dumpe la
    // réponse brute des tarifs + le détail du brouillon (pour comprendre « aucun tarif »). ──
    const ratesOrderId = String((req.query && req.query.ratesOrderId) || '').trim();
    if (ratesOrderId) {
      if (!jumingo.labelsEnabled()) return res.json({ error: 'JUMINGO_LABELS_ENABLED != true' });
      if (!mongoose.Types.ObjectId.isValid(ratesOrderId)) return res.json({ error: 'orderId invalide' });
      const order = await Order.findById(ratesOrderId).select('number shippingAddress userId totalCents').lean();
      if (!order) return res.json({ error: 'commande introuvable' });
      const user = order.userId ? await User.findById(order.userId).select('email').lean() : null;
      const toAddress = jumingo.buildToAddress(order.shippingAddress, (user && user.email) || '');
      const draft = await jumingo.createDraftShipment({
        fromAddress: jumingo.senderJumingoAddress(), toAddress, email: (user && user.email) || '',
        weightKg: Number(req.query.w) || 10, length: Number(req.query.l) || 30, width: Number(req.query.la) || 30, height: Number(req.query.h) || 30,
        contentDescription: 'Pièce auto', valueAmount: Math.round((order.totalCents || 10000) / 100), reference: order.number,
      });
      if (!draft.ok) return res.json({ step: 'createDraft', error: draft.error });
      const now = new Date(); const iso = (d) => d.toISOString().slice(0, 19) + 'Z';
      const detail = await jumingo._internal.apiGet('/shipments/' + encodeURIComponent(draft.shipmentId));
      const ratesRaw = await jumingo._internal.apiSend('POST', '/shipment-rates', {
        shipmentId: draft.shipmentId, pickupDate: iso(new Date(now.getTime() + 86400000)), deliveryDate: iso(new Date(now.getTime() + 14 * 86400000)), settings: { mode: 'm' },
      });
      return res.json({
        shipmentId: draft.shipmentId,
        sentToAddress: toAddress,
        draftStatus: (detail.body && (detail.body.status || (detail.body.data && detail.body.data.status))) || '(?)',
        draftMissing: (detail.body && (detail.body.import_messages || detail.body.warnings)) || null,
        ratesHttpStatus: ratesRaw.httpStatus,
        rawRates: ratesRaw.body != null ? ratesRaw.body : (ratesRaw.rawText || '').slice(0, 8000),
      });
    }

    const tn = String((req.query && req.query.tracking) || '').trim();
    if (!tn) return res.json({ error: 'Ajoute ?tracking=<numéro de suivi> ou ?ratesOrderId=<id commande> à l’URL.' });
    const list = await jumingo._internal.apiGet('/shipments?search=' + encodeURIComponent(tn));
    const parsed = await jumingo.getTrackingStatus(tn);
    return res.json({
      trackingNumber: tn,
      httpStatus: list.httpStatus,
      interpretation: parsed,
      rawResponse: list.body != null ? list.body : (list.rawText || '').slice(0, 6000),
    });
  } catch (err) {
    return res.json({ error: String(err && err.message ? err.message : err) });
  }
}

/* ÉTAPE 1 (GRATUITE) — prépare un brouillon d'envoi Jumingo + renvoie les tarifs.
 * Aucun débit. L'admin choisit ensuite un tarif et confirme l'achat. */
async function postAdminPrepareJumingoLabel(req, res) {
  try {
    const jumingo = require('../services/jumingo');
    if (!jumingo.labelsEnabled()) return res.status(400).json({ ok: false, error: "Création d'étiquette désactivée (définir JUMINGO_API_KEY + JUMINGO_LABELS_ENABLED=true sur Render)." });
    const orderId = req.params.orderId;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(400).json({ ok: false, error: 'Commande invalide.' });
    const order = await Order.findById(orderId).select('number shippingAddress userId totalCents').lean();
    if (!order) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });

    const weightKg = Number(req.body && req.body.weight);
    const length = Number(req.body && req.body.length);
    const width = Number(req.body && req.body.width);
    const height = Number(req.body && req.body.height);
    if (!(weightKg > 0) || !(length > 0) || !(width > 0) || !(height > 0)) {
      return res.status(400).json({ ok: false, error: 'Poids (kg) et dimensions L×l×H (cm) requis et positifs.' });
    }

    // Sens : 'envoi' (CPF → client, défaut) ou 'collecte' (client → CPF, pour
    // clonage / consigne — on inverse expéditeur et destinataire).
    const direction = (req.body && req.body.direction === 'collecte') ? 'collecte' : 'envoi';
    const user = order.userId ? await User.findById(order.userId).select('email').lean() : null;
    const email = (user && user.email) || '';
    const clientAddr = jumingo.buildToAddress(order.shippingAddress, email);
    if (!clientAddr.street || !clientAddr.zip || !clientAddr.city) {
      return res.status(400).json({ ok: false, error: 'Adresse client incomplète (rue / code postal / ville).' });
    }
    const fromAddress = direction === 'collecte' ? clientAddr : jumingo.senderJumingoAddress();
    const toAddress = direction === 'collecte' ? jumingo.senderJumingoAddress() : clientAddr;

    const draft = await jumingo.createDraftShipment({
      fromAddress, toAddress, email, weightKg, length, width, height,
      contentDescription: direction === 'collecte' ? 'Retour pièce auto' : 'Pièce auto',
      valueAmount: Math.round((order.totalCents || 10000) / 100), reference: order.number,
    });
    if (!draft.ok) return res.status(502).json({ ok: false, error: 'Jumingo (brouillon) : ' + draft.error });

    const now = new Date();
    const iso = (d) => d.toISOString().slice(0, 19) + 'Z';
    const pickup = iso(new Date(now.getTime() + 24 * 3600 * 1000));
    const delivery = iso(new Date(now.getTime() + 14 * 24 * 3600 * 1000));
    const rates = await jumingo.getShipmentRates({ shipmentId: draft.shipmentId, pickupDate: pickup, deliveryDate: delivery });
    if (!rates.ok) return res.status(502).json({ ok: false, error: 'Jumingo (tarifs) : ' + rates.error });

    return res.json({ ok: true, shipmentId: draft.shipmentId, pickupDate: pickup, direction, rates: rates.rates });
  } catch (err) {
    console.error('[admin] prepareJumingoLabel:', err && err.message);
    return res.status(500).json({ ok: false, error: 'Erreur serveur pendant la préparation.' });
  }
}

/* Crée le suivi (PDF + n° de suivi) sur la commande à partir d'une commande
 * Jumingo PAYÉE. Réutilisé par l'achat direct (SEPA) ET la finalisation après
 * paiement externe (PayPal/CB). Si PDF/suivi pas encore dispo → paiement non
 * confirmé (needsRetry, aucune modif). */
async function finalizeJumingoShipment(req, res, order, { orderNumber, shipmentId, direction, carrier }) {
  const jumingo = require('../services/jumingo');
  const isCollecte = direction === 'collecte';

  const pdf = await jumingo.getLabelPdf(orderNumber);
  const detail = await jumingo.getShipmentDetail(shipmentId);
  // Le PDF de l'étiquette est l'artefact qui compte (généré de façon asynchrone
  // après la commande / le paiement). Tant qu'il n'est pas prêt → on réessaie.
  if (!pdf.ok || !pdf.base64) {
    return res.json({ ok: false, needsRetry: true, error: 'Étiquette en cours de génération chez Jumingo. Patiente quelques secondes puis clique à nouveau sur « Récupérer l\'étiquette ».' });
  }

  // Idempotence : déjà enregistré → on nettoie le pending et on sort.
  if ((order.shipments || []).some((s) => s && s.jumingoShipmentId === shipmentId)) {
    order.pendingJumingoLabel = undefined;
    await order.save();
    return res.json({ ok: true, alreadyDone: true });
  }

  const trackingNumber = (detail.ok && detail.trackingNumber) || orderNumber;
  const shipment = {
    label: isCollecte ? 'Collecte' : 'Envoi',
    carrier: carrier || (detail.ok && detail.carrier) || 'Jumingo',
    trackingNumber,
    jumingoShipmentId: shipmentId,
    note: isCollecte
      ? `Collecte chez le client via Jumingo (commande ${orderNumber})`
      : `Étiquette créée via Jumingo (commande ${orderNumber})`,
    createdAt: new Date(),
    createdBy: (req.session && req.session.admin && req.session.admin.email) || '',
  };
  if (pdf.ok && pdf.base64) {
    const buf = Buffer.from(pdf.base64, 'base64');
    shipment.document = {
      originalName: pdf.name || `${isCollecte ? 'collecte' : 'etiquette'}-${order.number}.pdf`,
      mimeType: 'application/pdf', sizeBytes: buf.length, fileData: buf, uploadedAt: new Date(),
    };
  }
  order.shipments.push(shipment);
  if (!isCollecte && ['paid', 'processing'].includes(order.status)) {
    order.status = 'label_created';
    order._statusChangedBy = 'jumingo-label';
    order._statusChangeNote = 'Étiquette Jumingo créée — en attente de remise au transporteur';
  }
  order.pendingJumingoLabel = undefined;
  await order.save();

  req.session.adminOrderSuccess = isCollecte
    ? `Étiquette de collecte Jumingo récupérée ✓ (suivi ${trackingNumber}).`
    : `Étiquette Jumingo récupérée ✓ (suivi ${trackingNumber}). La commande est en « Étiquette créée ».`;
  return res.json({ ok: true, done: true, trackingNumber, hasPdf: !!(pdf.ok && pdf.base64) });
}

/* ÉTAPE 2 — sélectionne le tarif + crée la COMMANDE Jumingo. Paiement par
 * PayPal/CB : l'API renvoie une URL de paiement → on la renvoie au front
 * (AUCUN débit tant que l'admin n'a pas payé). Si paiement direct (SEPA, pas
 * d'URL), on finalise tout de suite. */
async function postAdminBuyJumingoLabel(req, res) {
  try {
    const jumingo = require('../services/jumingo');
    if (!jumingo.labelsEnabled()) return res.status(400).json({ ok: false, error: "Création d'étiquette désactivée." });
    const orderId = req.params.orderId;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(400).json({ ok: false, error: 'Commande invalide.' });
    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });

    const shipmentId = String((req.body && req.body.shipmentId) || '').trim();
    const tariffId = String((req.body && req.body.tariffId) || '').trim();
    const shippingType = String((req.body && req.body.shippingType) || 'shop').trim();
    const carrier = String((req.body && req.body.carrier) || '').trim();
    const pickupDate = String((req.body && req.body.pickupDate) || '').trim();
    const direction = (req.body && req.body.direction === 'collecte') ? 'collecte' : 'envoi';
    if (!shipmentId || !tariffId) return res.status(400).json({ ok: false, error: 'Envoi/tarif manquant.' });

    const dup = (order.shipments || []).some((s) => s && s.jumingoShipmentId === shipmentId)
      || (order.pendingJumingoLabel && order.pendingJumingoLabel.shipmentId === shipmentId);
    if (dup) return res.status(409).json({ ok: false, error: 'Une étiquette est déjà en cours / achetée pour cet envoi.' });

    /* Verrou atomique AVANT d'appeler Jumingo : deux requêtes simultanées passaient
       toutes deux le contrôle ci-dessus et achetaient deux étiquettes. */
    const marqueVerrou = new Date();
    const verrou = await Order.updateOne(
      { _id: order._id, $or: [{ jumingoAchatEnCoursAt: null }, { jumingoAchatEnCoursAt: { $lt: new Date(Date.now() - 2 * 60 * 1000) } }] },
      { $set: { jumingoAchatEnCoursAt: marqueVerrou } }
    );
    if (verrou.modifiedCount !== 1) {
      return res.status(409).json({ ok: false, error: 'Un achat d’étiquette est déjà en cours sur cette commande. Patiente quelques secondes puis recharge la page.' });
    }
    try {
      // Revérifie APRÈS le verrou, sur la commande relue (une autre requête a pu acheter entre-temps).
      const relue = await Order.findById(order._id).select('shipments.jumingoShipmentId pendingJumingoLabel').lean();
      const dejaAchete = relue && ((relue.shipments || []).some((s) => s && s.jumingoShipmentId === shipmentId)
        || (relue.pendingJumingoLabel && relue.pendingJumingoLabel.shipmentId === shipmentId));
      if (dejaAchete) return res.status(409).json({ ok: false, error: 'Une étiquette est déjà en cours / achetée pour cet envoi.' });

      const attach = await jumingo.attachRate(shipmentId, { tariffId, shippingType, pickupDate });
      if (!attach.ok) return res.status(502).json({ ok: false, error: 'Jumingo (sélection tarif) : ' + attach.error });

      const method = String(process.env.JUMINGO_PAYMENT_METHOD || 'rechnung').trim();
      const buy = await jumingo.purchaseLabel({ shipmentIds: [shipmentId], method });
      if (!buy.ok) return res.status(502).json({ ok: false, error: 'Jumingo (commande) : ' + buy.error });

      // Mémorise la commande Jumingo (pour récupérer l'étiquette / réessayer).
      order.pendingJumingoLabel = { orderNumber: buy.orderNumber, shipmentId, direction, carrier, createdAt: new Date() };
      await order.save();

      // PayPal/CB (returnUrl) : paiement externe à faire avant de récupérer.
      if (buy.returnUrl) {
        return res.json({ ok: true, needsPayment: true, returnUrl: buy.returnUrl, orderNumber: buy.orderNumber });
      }
      // rechnung/lastschrift : commande déjà passée → on récupère l'étiquette
      // (génération parfois asynchrone → finalize peut renvoyer needsRetry).
      return await finalizeJumingoShipment(req, res, order, { orderNumber: buy.orderNumber, shipmentId, direction, carrier });
    } finally {
      await Order.updateOne({ _id: order._id, jumingoAchatEnCoursAt: marqueVerrou }, { $set: { jumingoAchatEnCoursAt: null } }).catch(() => {});
    }
  } catch (err) {
    console.error('[admin] buyJumingoLabel:', err && err.message);
    return res.status(500).json({ ok: false, error: "Erreur serveur pendant la commande de l'étiquette." });
  }
}

/* ÉTAPE 3 — après le paiement externe : récupère le PDF + le suivi et finalise. */
async function postAdminFinalizeJumingoLabel(req, res) {
  try {
    const jumingo = require('../services/jumingo');
    if (!jumingo.labelsEnabled()) return res.status(400).json({ ok: false, error: "Création d'étiquette désactivée." });
    const orderId = req.params.orderId;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(400).json({ ok: false, error: 'Commande invalide.' });
    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    const p = order.pendingJumingoLabel;
    if (!p || !p.orderNumber || !p.shipmentId) return res.status(400).json({ ok: false, error: 'Aucune étiquette en attente de paiement.' });
    return finalizeJumingoShipment(req, res, order, { orderNumber: p.orderNumber, shipmentId: p.shipmentId, direction: p.direction, carrier: p.carrier });
  } catch (err) {
    console.error('[admin] finalizeJumingoLabel:', err && err.message);
    return res.status(500).json({ ok: false, error: "Erreur serveur pendant la récupération de l'étiquette." });
  }
}

/* COCKPIT « Expédition du jour » : commandes pièces (standard/échange) à préparer
 * et expédier. File priorisée (plus anciennes d'abord), liste de picking agrégée
 * (ce qu'il faut sortir de l'atelier en un passage), et état de prépa posé à la
 * main (todo/ready/blocked). PAS de gestion de stock — juste une aide au check. */
async function getAdminPreparation(req, res, next) {
  try {
    const Product = require('../models/Product');
    const orders = await Order.find({
      status: { $in: ['paid', 'processing', 'label_created'] },
      orderType: { $in: ['standard', 'exchange'] },
      archived: { $ne: true },
      deletedAt: null,
    }).sort({ createdAt: 1 }).limit(300).lean();

    const ids = [];
    orders.forEach((o) => (o.items || []).forEach((it) => { if (it.productId) ids.push(it.productId); }));
    const products = ids.length
      ? await Product.find({ _id: { $in: ids } }).select('name sku engineCode imageUrl galleryUrls slug category inStock').lean()
      : [];
    const byId = {};
    products.forEach((p) => { byId[String(p._id)] = p; });

    const now = Date.now();
    const DAY = 86400000;
    const enriched = orders.map((o) => {
      const items = (o.items || []).map((it) => {
        const p = it.productId ? byId[String(it.productId)] : null;
        return {
          name: it.name,
          ref: it.sku || (p && (p.engineCode || p.sku)) || '',
          quantity: it.quantity,
          image: (p && (p.imageUrl || (Array.isArray(p.galleryUrls) && p.galleryUrls[0]))) || '',
          slug: (p && p.slug) || '',
          category: (p && p.category) || '',
          inStock: p ? p.inStock : null,
        };
      });
      return {
        id: String(o._id),
        number: o.number,
        createdAt: o.createdAt,
        ageDays: Math.floor((now - new Date(o.createdAt).getTime()) / DAY),
        status: o.status,
        isExchange: o.orderType === 'exchange',
        customerName: (o.shippingAddress && o.shippingAddress.fullName) || '',
        city: (o.shippingAddress && o.shippingAddress.city) || '',
        itemCount: items.reduce((s, i) => s + i.quantity, 0),
        items,
        prepState: (o.preparation && o.preparation.state) || 'todo',
        prepNote: (o.preparation && o.preparation.note) || '',
        hasLabel: o.status === 'label_created' || (Array.isArray(o.shipments) && o.shipments.some((s) => s && s.trackingNumber && s.label !== 'Collecte')),
      };
    });

    const todo = enriched.filter((o) => o.prepState === 'todo');
    const ready = enriched.filter((o) => o.prepState === 'ready');
    const blocked = enriched.filter((o) => o.prepState === 'blocked');

    // Picking agrégé : ce qu'il faut sortir de l'atelier (todo + ready), groupé par pièce.
    // `parts` = quantité par commande, rupture comprise : la page recalcule la liste
    // dès qu'on change l'état d'une carte (avant : liste fausse jusqu'au rechargement).
    const pick = {};
    enriched.forEach((o) => {
      const bloquee = o.prepState === 'blocked';
      o.items.forEach((it) => {
        const key = (it.ref || it.name).toLowerCase().trim();
        if (!pick[key]) pick[key] = { label: it.name, ref: it.ref, image: it.image, qty: 0, orders: [], parts: {} };
        pick[key].parts[o.id] = (pick[key].parts[o.id] || 0) + it.quantity;
        if (bloquee) return;
        pick[key].qty += it.quantity;
        if (pick[key].orders.indexOf(o.number) === -1) pick[key].orders.push(o.number);
      });
    });
    const picking = Object.keys(pick).map((k) => pick[k]).sort((a, b) => b.qty - a.qty);

    return res.render('admin/preparation', {
      active: 'preparation',
      todo, ready, blocked, picking,
      counts: { total: enriched.length, todo: todo.length, ready: ready.length, blocked: blocked.length },
    });
  } catch (err) { return next(err); }
}

/* Cockpit « Consignes en attente » — tous les échanges dont le core (la
 * consigne) n'est pas encore revenu : qui, contact, montant, ancienneté,
 * retard. Lecture seule : sert à piloter les relances au cas par cas (le
 * détail commande permet déjà de relancer / marquer reçu). */
async function getAdminConsignes(req, res, next) {
  try {
    const User = require('../models/User');
    const NOT_BACK = ['pending', 'label_sent', 'in_transit', 'overdue'];
    const orders = await Order.find({
      orderType: { $in: ['exchange', 'exchange_cloning'] },
      returnStatus: { $in: NOT_BACK },
      archived: { $ne: true },
      deletedAt: null,
      status: { $nin: ['cancelled', 'failed', 'pending_payment', 'draft'] },
      // Consigne déjà cochée « reçue » (avant le correctif du statut) → plus en attente.
      ...require('../services/retourConsigne').SAUF_CONSIGNE_TOUTE_RECUE,
    })
      .select('number createdAt status returnStatus returnDates consigne.chargedTotalCents consigne.lines.receivedAt shippingAddress userId email items.name')
      .sort({ createdAt: 1 })
      .limit(500)
      .lean();

    const userIds = orders.map((o) => o.userId).filter(Boolean);
    const users = userIds.length
      ? await User.find({ _id: { $in: userIds } }).select('email firstName lastName').lean()
      : [];
    const userById = {};
    users.forEach((u) => { userById[String(u._id)] = u; });

    const now = Date.now();
    const DAY = 86400000;
    const rows = orders.map((o) => {
      const dueRaw = o.returnDates && o.returnDates.returnDueDate ? new Date(o.returnDates.returnDueDate).getTime() : null;
      const overdueDays = dueRaw ? Math.floor((now - dueRaw) / DAY) : null; // >0 retard, <=0 reste, null = pas d'échéance
      const consigneCents = (o.consigne && o.consigne.chargedTotalCents) || 0;
      const u = o.userId ? userById[String(o.userId)] : null;
      return {
        id: String(o._id),
        number: o.number,
        ageDays: Math.floor((now - new Date(o.createdAt).getTime()) / DAY),
        returnStatus: o.returnStatus,
        customerName: (o.shippingAddress && o.shippingAddress.fullName) || '',
        phone: (o.shippingAddress && o.shippingAddress.phone) || '',
        email: o.email || (u && u.email) || '',
        consigneCents,
        hasDeposit: consigneCents > 0,
        dueDate: dueRaw ? new Date(dueRaw) : null,
        overdueDays,
        itemName: (o.items && o.items[0] && o.items[0].name) || '',
      };
    });

    const overdue = rows.filter((r) => r.overdueDays !== null && r.overdueDays > 0).sort((a, b) => b.overdueDays - a.overdueDays);
    const noDeadline = rows.filter((r) => r.overdueDays === null).sort((a, b) => b.ageDays - a.ageDays);
    const upcoming = rows.filter((r) => r.overdueDays !== null && r.overdueDays <= 0).sort((a, b) => b.overdueDays - a.overdueDays);

    const totalDepositCents = rows.reduce((s, r) => s + r.consigneCents, 0);

    return res.render('admin/consignes', {
      active: 'consignes',
      overdue, noDeadline, upcoming,
      counts: { total: rows.length, overdue: overdue.length, noDeadline: noDeadline.length, upcoming: upcoming.length },
      totalDepositCents,
    });
  } catch (err) { return next(err); }
}

/* Met à jour l'état de prépa d'une commande (todo/ready/blocked) + note. AJAX. */
async function postAdminPreparationState(req, res) {
  try {
    const orderId = req.params.orderId;
    if (!mongoose.Types.ObjectId.isValid(orderId)) return res.status(400).json({ ok: false, error: 'Commande invalide.' });
    const state = (req.body && ['todo', 'ready', 'blocked'].includes(req.body.state)) ? req.body.state : null;
    if (!state) return res.status(400).json({ ok: false, error: 'État invalide.' });
    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ ok: false, error: 'Commande introuvable.' });
    const note = (req.body && req.body.note != null) ? String(req.body.note) : ((order.preparation && order.preparation.note) || '');
    order.preparation = {
      state,
      note: note.slice(0, 300),
      updatedAt: new Date(),
      updatedBy: (req.session && req.session.admin && req.session.admin.email) || '',
    };
    await order.save();
    return res.json({ ok: true, state });
  } catch (err) {
    console.error('[admin] preparationState:', err && err.message);
    return res.status(500).json({ ok: false, error: 'Erreur serveur.' });
  }
}

module.exports = {
  getAdminPreparation,
  getAdminConsignes,
  postAdminPreparationState,
  postAdminSyncShipmentTracking,
  getAdminJumingoDebug,
  postAdminPrepareJumingoLabel,
  postAdminBuyJumingoLabel,
  postAdminFinalizeJumingoLabel,
  getAdminHeroSettingsPage,
  postAdminHeroSettings,
  postAdminHeroUploadImage,
  getAdminFeaturedProductsPage,
  postAdminFeaturedProducts,
  getAdminLogin,
  postAdminLogin,
  getAdminLogin2fa,
  postAdminLogin2fa,
  getAdminProfileSecurity,
  postSetupTwoFactor,
  postConfirmTwoFactor,
  postDisableTwoFactor,
  postAdminLogout,
  getAdminResetPassword,
  postAdminResetPassword,
  postAdminGenerateProductDraft,
  postAdminBulkGenerateProductDrafts,
  getAdminGenerateProductDraftStatus,
  postAdminCancelProductDraft,
  postAdminCancelAllProductDrafts,
  getAdminDashboard,
  getAdminMarketingPage,
  getAdminFinancePage,
  getAdminVisitorsListPage,
  getAdminVisitorDetailPage,
  getAdminVisitorEventsApi,
  getAdminOrdersPage,
  getAdminOrderDetailPage,
  postAdminUpdateOrderStatus,
  postAdminUpdateOrderSourcing,
  postAdminAvancerCommande,
  getAdminOrderRow,
  postAdminDeliveryEstimate,
  postAdminBulkTrashOrders,
  getAdminOrdersLabelsPdf,
  postAdminUpdateOrderVatScheme,
  getAdminOrderPurchaseInvoice,
  postAdminDeleteOrderPurchaseInvoice,
  postAdminUpdateOrderType,
  postAdminMarkOrderConsigneReceived,
  postAdminAddOrderShipment,
  getAdminShipmentDocument,
  postAdminRefundOrder,
  postAdminRefundConsigne,
  getAdminOrderCreditNotePdf,
  postAdminCreateCreditNote,
  postAdminUploadOrderDocument,
  getAdminOrderDocument,
  getAdminOrderDocumentDownload,
  postAdminDeleteOrderDocument,
  postAdminDeleteOrderShipment,
  postAdminDeleteOrder,
  postAdminHardDeleteOrder,
  postAdminRestoreOrder,
  postAdminArchiveOrder,
  postAdminUnarchiveOrder,
  postAdminBulkDeleteOrders,
  postAdminCreateReturnFromOrder,
  postAdminRecaptureScalapayOrder,
  getAdminCatalogPage,
  getAdminCategoriesPage,
  postAdminCreateCategory,
  postAdminBulkDeleteCategories,
  postAdminUpdateCategory,
  postAdminToggleCategory,
  getAdminCategoryCleanupPage,
  postAdminCategoryMerge,
  postAdminDeleteCategory,
  getAdminShippingClassesPage,
  postAdminCreateShippingClass,
  postAdminUpdateShippingClass,
  postAdminDeleteShippingClass,
  getAdminProductOptionTemplatesPage,
  postAdminCreateProductOptionTemplate,
  postAdminUpdateProductOptionTemplate,
  postAdminToggleProductOptionTemplate,
  getAdminInfoBlocksPage,
  postAdminCreateInfoBlock,
  postAdminUpdateInfoBlock,
  postAdminToggleInfoBlock,
  postAdminDeleteInfoBlock,
  getAdminNewProductPage,
  postAdminCreateProduct,
  getAdminEditProductPage,
  postAdminUpdateProduct,
  postAdminDeleteProduct,
  postAdminUpdateProductCostInline,
  postAdminImportProducts,
  getAdminExportProduct,
  postAdminDuplicateProduct,
  postAdminBulkDeleteProducts,
  postAdminBulkUpdateProducts,
  getAdminClientsPage,
  getAdminClientDetailPage,
  postAdminUpdateClientDiscount,
  getAdminPromoCodesPage,
  postAdminCreatePromoCode,
  postAdminUpdatePromoCode,
  postAdminDeletePromoCode,
  getAdminReturnsPage,
  getAdminReturnDetailPage,
  postAdminUpdateReturnStatus,
  postAdminUpdateReturnNote,
  getAdminVehicleMakesPage,
  postAdminCreateVehicleMake,
  postAdminUpdateVehicleMake,
  postAdminDeleteVehicleMake,
  postAdminAddVehicleModel,
  postAdminUpdateVehicleModel,
  postAdminDeleteVehicleModel,
  getAdminSettingsPage,
  postAdminCreateBackofficeUser,
  postAdminToggleBackofficeUser,
  postAdminUpdateBackofficeUserName,
  postAdminResetBackofficeUserPassword,
  postAdminChangeOwnPassword,
  getAdminInvoiceSettingsPage,
  postAdminInvoiceSettings,
  getAdminSiteSettingsPage,
  postAdminSiteSettings,
  getAdminCartActivityPage,
  getAdminNewOrderPage,
  getAdminClientSearchApi,
  postAdminCreateClientApi,
  postAdminCreateManualOrder,
  postAdminValidateDraftOrder,
  getAdminOrderTimelineApi,
  postAdminAdvanceOrder,
  getAdminAlertsApi,
};
