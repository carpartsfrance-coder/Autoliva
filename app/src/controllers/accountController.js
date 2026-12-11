const mongoose = require('mongoose');
const fs = require('fs');

const crypto = require('crypto');

const User = require('../models/User');
const Order = require('../models/Order');
const Product = require('../models/Product');
const demoProducts = require('../demoProducts');

const track17 = require('../services/track17');
const trackingLinks = require('../services/trackingLinks');
const emailService = require('../services/emailService');
const { buildOrderInvoicePdfBuffer } = require('../services/invoicePdf');
const { ensureInvoiceIssuedForPaidOrder } = require('../services/orderInvoices');
const productOptions = require('../services/productOptions');
const productDocStorage = require('../services/productDocStorage');
const productDocAccess = require('../services/productDocAccess');
const { logExistingCartItems } = require('../services/cartEventLogger');
const { getSiteUrlFromEnv } = require('../services/siteUrl');
const { buildUserData } = require('../services/enhancedConversionData');
const { track: trackEvent, rememberEmail } = require('../services/eventTracker');
const brand = require('../config/brand');
const { applyCheckoutLocale, t: traduire } = require('../services/i18n');
const productI18n = require('../services/productI18n');
const { cleDelaiLivraison } = require('../services/shippingPricing');
const { estFormatTvaUe } = require('../services/viesValidator');

const LOGIN_BUCKETS = new Map();
const REGISTER_BUCKETS = new Map();
const FORGOT_BUCKETS = new Map();
const RESET_BUCKETS = new Map();

function getClientIp(req) {
  const xfwd = req && req.headers ? req.headers['x-forwarded-for'] : null;
  const fromHeader = Array.isArray(xfwd) ? xfwd[0] : typeof xfwd === 'string' ? xfwd.split(',')[0] : '';
  const candidate = getTrimmedString(fromHeader) || (req && req.ip ? String(req.ip) : '');
  return candidate || 'unknown';
}

function consumeRateLimit(buckets, key, { limit, windowMs } = {}) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 20;
  const safeWindowMs = Number.isFinite(windowMs) ? Math.max(1000, Math.floor(windowMs)) : 10 * 60 * 1000;
  const now = Date.now();
  const entry = buckets.get(key);

  if (!entry || typeof entry.resetAt !== 'number' || now >= entry.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + safeWindowMs });
    return { limited: false, remaining: safeLimit - 1 };
  }

  entry.count += 1;
  const remaining = Math.max(0, safeLimit - entry.count);
  return { limited: entry.count > safeLimit, remaining };
}

function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : value ? String(value).trim() : '';
}

function getCart(req) {
  if (!req.session.cart) {
    req.session.cart = { items: {} };
  }

  return req.session.cart;
}

function getForgotPassword(req, res) {
  // Lien « Passwort vergessen? » de la connexion allemande : même langue que le tunnel.
  const lang = applyCheckoutLocale(req, res);
  const dbConnected = mongoose.connection.readyState === 1;

  return res.render('account/forgot-password', {
    title: `${traduire(lang, 'account.forgotTitle')} - ${brand.NAME}`,
    dbConnected,
    errorMessage: null,
    successMessage: null,
    email: '',
  });
}

async function postForgotPassword(req, res, next) {
  try {
    const lang = applyCheckoutLocale(req, res);
    const dbConnected = mongoose.connection.readyState === 1;
    const email = normalizeEmail(req.body.email);

    const ip = getClientIp(req);
    const honeypot = getTrimmedString(req.body && req.body.website);
    if (honeypot) {
      return res.render('account/forgot-password', {
        title: `${traduire(lang, 'account.forgotTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: null,
        successMessage: traduire(lang, 'account.forgotSent'),
        email: '',
      });
    }

    const limit = consumeRateLimit(FORGOT_BUCKETS, ip, { limit: 10, windowMs: 10 * 60 * 1000 });
    if (limit.limited) {
      return res.status(429).render('account/forgot-password', {
        title: `${traduire(lang, 'account.forgotTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errTooManyAttempts'),
        successMessage: null,
        email,
      });
    }

    if (!email) {
      return res.status(400).render('account/forgot-password', {
        title: `${traduire(lang, 'account.forgotTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errEmailRequired'),
        successMessage: null,
        email,
      });
    }

    if (!dbConnected) {
      return res.status(503).render('account/forgot-password', {
        title: `${traduire(lang, 'account.forgotTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errForgotDbUnavailable'),
        successMessage: null,
        email,
      });
    }

    /* `lang` : l'e-mail de réinitialisation part dans la langue du compte
       (langueDe lit user.lang) — sans ce champ, il partait toujours en français. */
    const user = await User.findOne({ email }).select('_id email firstName lang').lean();
    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = sha256Hex(token);
      const ttlMinutes = getResetPasswordTtlMinutes();
      const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            resetPasswordTokenHash: tokenHash,
            resetPasswordExpiresAt: expiresAt,
          },
        }
      );

      const resetUrl = buildResetUrl(token, user.lang);
      if (resetUrl) {
        try {
          await emailService.sendResetPasswordEmail({ user, resetUrl });
        } catch (err) {
          console.error('Erreur email reset mot de passe :', err && err.message ? err.message : err);
        }
      }
    }

    return res.render('account/forgot-password', {
      title: `${traduire(lang, 'account.forgotTitle')} - ${brand.NAME}`,
      dbConnected,
      errorMessage: null,
      successMessage: traduire(lang, 'account.forgotSent'),
      email: '',
    });
  } catch (err) {
    return next(err);
  }
}

async function getResetPassword(req, res, next) {
  try {
    /* Page ouverte depuis l'e-mail (souvent avec ?lang=de) ou la connexion
       allemande : même langue que le tunnel, comme « mot de passe oublié ». */
    const lang = applyCheckoutLocale(req, res);
    const dbConnected = mongoose.connection.readyState === 1;
    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const tokenHash = token ? sha256Hex(token) : '';

    if (!dbConnected) {
      return res.status(503).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errForgotDbUnavailable'),
        successMessage: null,
        token,
      });
    }

    if (!tokenHash) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errResetLinkInvalid'),
        successMessage: null,
        token: '',
      });
    }

    const user = await User.findOne({
      resetPasswordTokenHash: tokenHash,
      resetPasswordExpiresAt: { $gt: new Date() },
    }).select('_id').lean();

    if (!user) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errResetLinkExpired'),
        successMessage: null,
        token: '',
      });
    }

    return res.render('account/reset-password', {
      title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
      dbConnected,
      errorMessage: null,
      successMessage: null,
      token,
    });
  } catch (err) {
    return next(err);
  }
}

async function postResetPassword(req, res, next) {
  try {
    const lang = applyCheckoutLocale(req, res);
    const dbConnected = mongoose.connection.readyState === 1;
    const token = typeof req.body.token === 'string' ? req.body.token.trim() : '';
    const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
    const confirmPassword = typeof req.body.confirmPassword === 'string' ? req.body.confirmPassword : '';

    const ip = getClientIp(req);
    const honeypot = getTrimmedString(req.body && req.body.website);
    if (honeypot) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errResetLinkExpired'),
        successMessage: null,
        token: '',
      });
    }

    const limit = consumeRateLimit(RESET_BUCKETS, ip, { limit: 15, windowMs: 10 * 60 * 1000 });
    if (limit.limited) {
      return res.status(429).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errTooManyAttempts'),
        successMessage: null,
        token,
      });
    }

    if (!dbConnected) {
      return res.status(503).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errForgotDbUnavailable'),
        successMessage: null,
        token,
      });
    }

    if (!token) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errResetLinkInvalid'),
        successMessage: null,
        token: '',
      });
    }

    if (!newPassword || !confirmPassword) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errFillAllFields'),
        successMessage: null,
        token,
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errPasswordTooShort'),
        successMessage: null,
        token,
      });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errPasswordMismatch'),
        successMessage: null,
        token,
      });
    }

    const tokenHash = sha256Hex(token);
    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPassword(newPassword, newSalt);

    const updateResult = await User.updateOne(
      {
        resetPasswordTokenHash: tokenHash,
        resetPasswordExpiresAt: { $gt: new Date() },
      },
      {
        $set: {
          passwordSalt: newSalt,
          passwordHash: newHash,
          resetPasswordTokenHash: '',
          resetPasswordExpiresAt: null,
        },
      }
    );

    if (!updateResult || updateResult.modifiedCount !== 1) {
      return res.status(400).render('account/reset-password', {
        title: `${traduire(lang, 'account.resetTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errResetLinkExpired'),
        successMessage: null,
        token: '',
      });
    }

    if (req.session) {
      req.session.accountSuccess = traduire(lang, 'account.passwordResetDone');
    }
    return res.redirect('/compte/connexion');
  } catch (err) {
    return next(err);
  }
}

function getSafeReturnTo(value) {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/')) return null;
  if (value.startsWith('//')) return null;
  /* « /\exemple.com » : certains navigateurs lisent la barre oblique inverse comme
     « / » et sortent du site. */
  if (value.startsWith('/\\')) return null;
  return value;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function getPublicBaseUrl() {
  return getSiteUrlFromEnv();
}

function getResetPasswordTtlMinutes() {
  const raw = typeof process.env.RESET_PASSWORD_TOKEN_TTL_MINUTES === 'string'
    ? process.env.RESET_PASSWORD_TOKEN_TTL_MINUTES.trim()
    : '';
  const n = Number.parseInt(raw || '60', 10);
  if (!Number.isFinite(n) || n < 10) return 60;
  return Math.min(24 * 60, n);
}

function buildResetUrl(token, lang) {
  const base = getPublicBaseUrl();
  if (!base) return '';
  /* Le lien s'ouvre souvent dans une session neuve (autre appareil, messagerie) :
     ?lang=de y rétablit la langue du compte, sinon la page était en français. */
  const suffixeLangue = (lang === 'de' || lang === 'en') ? `&lang=${lang}` : '';
  return `${base.replace(/\/$/, '')}/compte/reinitialiser-mot-de-passe?token=${encodeURIComponent(String(token))}${suffixeLangue}`;
}

/* Consigne ENCAISSÉE à la commande (caution) : l'argent est déjà chez nous.
   Passé l'échéance, rien n'est « dû » — seul le remboursement est perdu. Les
   pages client annonçaient pourtant un « Montant dû » sur ces lignes. */
function consigneLigneEncaissee(ligne) {
  return !!(ligne && (ligne.charged === true || Number(ligne.chargedCents) > 0));
}

function computeConsigneSummaryForOrder(order, lang = 'fr') {
  const lines = order && order.consigne && Array.isArray(order.consigne.lines)
    ? order.consigne.lines
    : [];
  const clean = lines.filter(Boolean);
  if (!clean.length) {
    return {
      hasConsigne: false,
      label: '',
      className: '',
    };
  }

  const now = new Date();
  const startToday = new Date(now);
  startToday.setHours(0, 0, 0, 0);

  let minDaysLeft = null;
  let hasOverdue = false;
  let hasChargedOverdue = false;
  let hasPending = false;
  let totalDueCents = 0;

  for (const l of clean) {
    if (!l) continue;
    const qty = Number.isFinite(l.quantity) ? l.quantity : 1;
    const amountCents = Number.isFinite(l.amountCents) ? l.amountCents : 0;
    const lineTotalCents = qty * amountCents;
    const isReceived = !!l.receivedAt;

    if (!isReceived) {
      hasPending = true;
    }

    const dueAt = l.dueAt ? new Date(l.dueAt) : null;
    let daysLeft = null;
    if (dueAt && !Number.isNaN(dueAt.getTime())) {
      const dueDay = new Date(dueAt);
      dueDay.setHours(0, 0, 0, 0);
      daysLeft = Math.ceil((dueDay.getTime() - startToday.getTime()) / (24 * 60 * 60 * 1000));
    }

    if (!isReceived && daysLeft !== null && daysLeft < 0) {
      if (consigneLigneEncaissee(l)) {
        hasChargedOverdue = true;
      } else {
        hasOverdue = true;
        totalDueCents += lineTotalCents;
      }
    }

    if (!isReceived && daysLeft !== null) {
      if (minDaysLeft === null || daysLeft < minDaysLeft) minDaysLeft = daysLeft;
    }
  }

  /* Liste « Meine Bestellungen » en allemand : ces libellés restaient en
     français à côté du statut traduit. */
  const de = lang === 'de';
  const en = lang === 'en';
  /* Anglais : « exchange surcharge » (consigne remboursable au retour de la pièce usagée). */
  const enLabel = {
    overdue: () => `Exchange surcharge overdue • Amount due: ${formatEuro(totalDueCents)}`,
    charged: 'Exchange surcharge • Return deadline passed',
    days: () => `Exchange surcharge • Days remaining: ${minDaysLeft}`,
    pending: 'Exchange surcharge • Return your old part after delivery',
    received: 'Exchange surcharge • Old part received',
  };

  if (hasOverdue) {
    return {
      hasConsigne: true,
      label: en ? enLabel.overdue() : de
        ? `Pfand überfällig • Fälliger Betrag: ${formatEuro(totalDueCents)}`
        : `Consigne en retard • Montant dû : ${formatEuro(totalDueCents)}`,
      className: 'text-red-700',
    };
  }

  if (hasChargedOverdue) {
    return {
      hasConsigne: true,
      label: en ? enLabel.charged : de ? 'Pfand • Rückgabefrist überschritten' : 'Consigne • Délai de retour dépassé',
      className: 'text-red-700',
    };
  }

  if (minDaysLeft !== null) {
    return {
      hasConsigne: true,
      label: en ? enLabel.days() : de ? `Pfand • Verbleibende Tage: ${minDaysLeft}` : `Consigne • Jours restants : ${minDaysLeft}`,
      className: 'text-amber-800',
    };
  }

  if (hasPending) {
    return {
      hasConsigne: true,
      label: en ? enLabel.pending : de ? 'Pfand • Rücksendung nach Zustellung' : 'Consigne • À retourner après livraison',
      className: 'text-slate-700',
    };
  }

  return {
    hasConsigne: true,
    label: en ? enLabel.received : de ? 'Pfand • Eingegangen' : 'Consigne • Reçue',
    className: 'text-green-700',
  };
}

async function getInvoicesPage(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('account/invoices', {
        title: `Mes factures - ${brand.NAME}`,
        dbConnected,
        invoices: [],
      });
    }

    const orders = await Order.find({ userId: sessionUser._id, paymentStatus: 'paid' })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    for (let i = 0; i < orders.length; i += 1) {
      const o = orders[i];
      try {
        const refreshed = await ensureInvoiceIssuedForPaidOrder(o._id);
        if (refreshed && refreshed.invoice) {
          orders[i] = { ...o, invoice: refreshed.invoice };
        }
      } catch (err) {
        // ignore
      }
    }

    const invoices = orders.map((o) => ({
      id: String(o._id),
      number: o && o.invoice && o.invoice.number ? String(o.invoice.number) : o.number,
      date: formatDateFR(getInvoiceDisplayDate(o)),
      total: formatEuro(getOrderTotalCents(o)),
    }));

    return res.render('account/invoices', {
      title: `Mes factures - ${brand.NAME}`,
      dbConnected,
      invoices,
    });
  } catch (err) {
    return next(err);
  }
}

async function getOrderDetailPage(req, res, next) {
  try {
    /* Page d'arrivée après le paiement Mollie : un client allemand y tombait
       sur une confirmation entièrement en français. Même langue que le tunnel. */
    const lang = applyCheckoutLocale(req, res);
    const formatDateHeure = lang === 'de' ? formatDateTimeDE : (lang === 'en' ? formatDateTimeEN : formatDateTimeFR);
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;
    const { orderId } = req.params;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: traduire(lang, 'error.500.title'),
      });
    }

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).render('errors/404', {
        title: traduire(lang, 'error.404.title'),
      });
    }

    const order = await Order.findOne({ _id: orderId, userId: sessionUser._id }).lean();

    if (!order) {
      return res.status(404).render('errors/404', {
        title: traduire(lang, 'error.404.title'),
      });
    }

    const productMap = new Map();

    if (Array.isArray(order.items)) {
      const productIds = order.items
        .map((it) => (it && it.productId ? String(it.productId) : null))
        .filter(Boolean);

      const validProductIds = productIds.filter((id) => mongoose.Types.ObjectId.isValid(id));

      if (validProductIds.length) {
        /* `name` + traduction allemande : la confirmation affichait le nom
           français figé sur la commande, alors que le panier et le paiement
           montraient la fiche traduite. */
        const products = await Product.find({ _id: { $in: validProductIds } })
          .select('_id name imageUrl inStock brand category compatibility localizations.de.name localizations.de.translatedAt localizations.en.name localizations.en.translatedAt')
          .lean();

        for (const p of products) {
          productMap.set(String(p._id), p);
        }
      }

      for (const p of demoProducts) {
        if (!productMap.has(String(p._id))) {
          productMap.set(String(p._id), p);
        }
      }
    }

    const shippingCostCents = Number.isFinite(order.shippingCostCents) ? order.shippingCostCents : 0;

    const fallbackItemsSubtotalCents = Array.isArray(order.items)
      ? order.items.reduce((sum, it) => {
          if (!it || !Number.isFinite(it.lineTotalCents)) return sum;
          return sum + it.lineTotalCents;
        }, 0)
      : 0;

    const itemsSubtotalCents = Number.isFinite(order.itemsSubtotalCents)
      ? order.itemsSubtotalCents
      : fallbackItemsSubtotalCents;

    const clientDiscountCents = Number.isFinite(order.clientDiscountCents) ? order.clientDiscountCents : 0;
    const promoDiscountCents = Number.isFinite(order.promoDiscountCents) ? order.promoDiscountCents : 0;
    const itemsTotalAfterDiscountCents = Number.isFinite(order.itemsTotalAfterDiscountCents)
      ? order.itemsTotalAfterDiscountCents
      : Math.max(0, itemsSubtotalCents - clientDiscountCents - promoDiscountCents);

    const totalCents = Number.isFinite(order.totalCents)
      ? order.totalCents
      : itemsTotalAfterDiscountCents + shippingCostCents;

    /* La consigne ENCAISSÉE est une caution remboursable : hors base TVA, comme
       sur la facture PDF (invoicePdf.js, computeTotals). Calculée sur le total
       Pfand compris, la TVA de la confirmation (248 €) contredisait le panier et
       la facture (231,50 €), et aucune ligne n'expliquait les 99 € d'écart. */
    const consigneLignesBrutes = order && order.consigne && Array.isArray(order.consigne.lines)
      ? order.consigne.lines.filter(Boolean)
      : [];
    const consigneChargedCents = order && order.consigne && Number.isFinite(order.consigne.chargedTotalCents) && order.consigne.chargedTotalCents > 0
      ? order.consigne.chargedTotalCents
      : consigneLignesBrutes
        .filter((l) => consigneLigneEncaissee(l))
        .reduce((sum, l) => sum + (Number(l.chargedCents) || 0), 0);
    const taxableCents = Math.max(0, totalCents - consigneChargedCents);
    /* Autoliquidation UE ou export Grande-Bretagne : le montant encaissé est
       déjà HT. En retirer 20 % une seconde fois inventait une TVA payée. */
    const horsTaxe = !!(order.vat && (order.vat.reverseCharge || order.vat.export));
    const htCents = horsTaxe ? taxableCents : Math.round(taxableCents / 1.2);
    const vatCents = taxableCents - htCents;

    const statusBanner = getOrderStatusBanner(order);
    /* Délai du bandeau « expédiée » : celui du PAYS de livraison (mêmes clés que
       le tunnel), pas de la langue — l'Autriche voyait « 2–4 Werktage » après
       avoir lu « 4-6 Werktage » au paiement. Le texte français d'une commande
       livrée en métropole ne change pas. */
    let statusSubtitle = texteCommande(lang, statusBanner.subtitle);
    if (
      order.status === 'shipped'
      && statusBanner.subtitle === SOUS_TITRE_EXPEDIEE
      && order.shippingMethod !== 'retrait'
      && order.shippingAddress
    ) {
      const cleDelai = cleDelaiLivraison({
        country: order.shippingAddress.country,
        postalCode: order.shippingAddress.postalCode,
      });
      if (!(lang === 'fr' && cleDelai === 'shipping.homeDesc')) {
        statusSubtitle = `${traduire(lang, cleDelai)}.`;
      }
    }

    /* Nom affiché d'un article (ou d'une ligne de consigne) : la fiche traduite
       quand la page est en allemand, sinon le nom figé sur la commande. */
    const nomAffiche = (productId, nomCommande) => {
      if (!productI18n.isSupportedLang(lang) || !productId) return nomCommande;
      const p = productMap.get(String(productId));
      const traduit = p ? productI18n.localizeProduct(p, lang) : null;
      return (traduit && traduit.name) || nomCommande;
    };

    const invoiceNumber = order && order.invoice && typeof order.invoice.number === 'string' ? order.invoice.number.trim() : '';
    const hasInvoice = getTrimmedString(order.paymentStatus).toLowerCase() === 'paid';
    const invoiceUrl = hasInvoice ? `/compte/commandes/${encodeURIComponent(String(order._id))}/facture.pdf` : '';

    const consigneLines = order && order.consigne && Array.isArray(order.consigne.lines)
      ? order.consigne.lines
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
        const charged = consigneLigneEncaissee(l);

        return {
          name: nomAffiche(l.productId, l.name) || (lang === 'de' ? 'Produkt' : (lang === 'en' ? 'Product' : 'Produit')),
          sku: l.sku || '',
          quantity: qty,
          amount: formatEuro(amountCents),
          total: formatEuro(totalLineCents),
          startAt: l.startAt ? formatDateHeure(l.startAt) : '',
          /* Le délai de retour, tel qu'annoncé dans tout le tunnel : la page
             commande disait « Frist beginnt nach der Zustellung » sans le
             nombre de jours affiché partout ailleurs. */
          delayDays: Number.isFinite(l.delayDays) && l.delayDays > 0 ? Math.floor(l.delayDays) : null,
          dueAt: dueAt ? formatDateHeure(dueAt) : '',
          receivedAt: receivedAt ? formatDateHeure(receivedAt) : '',
          daysLeft,
          isReceived,
          isOverdue,
          /* Encaissée à la commande : le texte, le statut et le montant dû en
             dépendent (une caution déjà payée n'est jamais « due »). */
          charged,
          isRefunded: !!l.refundedAt,
          totalCents: totalLineCents,
        };
      });

    // Seules les consignes NON encaissées peuvent devenir un montant dû.
    const totalDueCents = viewConsigneLines
      .filter((l) => l && l.isOverdue && !l.charged)
      .reduce((sum, l) => sum + (Number(l.totalCents) || 0), 0);

    const consigne = {
      hasConsigne: viewConsigneLines.length > 0,
      hasOverdue: viewConsigneLines.some((l) => l && l.isOverdue && !l.charged),
      hasPending: viewConsigneLines.some((l) => l && !l.isReceived),
      hasCharged: viewConsigneLines.some((l) => l && l.charged),
      hasUncharged: viewConsigneLines.some((l) => l && !l.charged),
      chargedTotal: formatEuro(consigneChargedCents),
      chargedTotalCents: consigneChargedCents,
      lines: viewConsigneLines,
      totalDue: formatEuro(totalDueCents),
      totalDueCents,
    };

    /* === GA4/GTM : déclenche `purchase` UNE seule fois par commande ===
       Update atomique : seule la requête qui fait passer le flag à `true`
       voit `firePurchase = true`. Évite les doubles comptages au reload. */
    let firePurchase = false;
    const isPaidOrFulfilled = ['paid', 'processing', 'label_created', 'shipped', 'delivered', 'completed']
      .includes(getTrimmedString(order.status).toLowerCase());

    if (isPaidOrFulfilled && !order.analyticsTracked) {
      try {
        const result = await Order.updateOne(
          { _id: order._id, analyticsTracked: { $ne: true } },
          { $set: { analyticsTracked: true } }
        );
        if (result && (result.modifiedCount === 1 || result.nModified === 1)) {
          firePurchase = true;
        }
      } catch (err) {
        console.error('[ga4-purchase] flag set failed', err && err.message);
      }
    }

    // Enhanced Conversions for Google Ads — payload normalisé poussé dans
    // dataLayer côté client. GTM se charge du hash sha256 + envoi.
    const enhancedConversionUserData = buildUserData({
      email: sessionUser && sessionUser.email,
      address: order.shippingAddress || order.billingAddress || null,
    });

    // Documents techniques des produits commandés (téléchargeables par le
    // propriétaire connecté — la route gère l'auth). Liens relatifs.
    let technicalDocs = [];
    try {
      const productIds = (order.items || []).map((it) => it.productId).filter(Boolean);
      if (productIds.length) {
        const docProducts = await Product.find({ _id: { $in: productIds } }).select('name technicalDocs localizations.de.name localizations.en.name').lean();
        const oid = String(order._id);
        for (const p of docProducts) {
          for (const d of (Array.isArray(p.technicalDocs) ? p.technicalDocs : [])) {
            if (!d || !d.fileId) continue;
            technicalDocs.push({
              title: (d.title && String(d.title).trim()) || d.filename || 'Document technique',
              productName: (productI18n.isSupportedLang(lang) ? productI18n.localizeProduct(p, lang).name : p.name) || '',
              url: `/compte/commandes/${oid}/doc-technique/${d._id}`,
            });
          }
        }
      }
    } catch (_) {}

    return res.render('account/order', {
      title: `${traduire(lang, 'account.orderTitle', { number: order.number })} - ${brand.NAME}`,
      dbConnected,
      enhancedConversionUserData,
      technicalDocs,
      order: {
        id: String(order._id),
        number: order.number,
        invoiceNumber,
        invoiceUrl,
        hasInvoice,
        date: formatDateFR(order.createdAt),
        dateTime: formatDateHeure(order.createdAt),
        status: texteCommande(lang, formatOrderStatus(order.status)),
        statusKey: order.status,
        statusTitle: texteCommande(lang, statusBanner.title),
        statusSubtitle,
        statusBgClass: statusBanner.bgClass || 'bg-blue-600',
        statusIcon: statusBanner.icon || 'inventory_2',
        paymentRetryUrl: order.status === 'pending_payment' ? (order.mollieCheckoutUrl || order.scalapayCheckoutUrl || '') : '',
        orderType: order.orderType || 'standard',
        cloningStatus: order.cloningStatus || null,
        cloningDates: {
          labelSentAt: order.cloningDates && order.cloningDates.labelSentAt ? formatDateHeure(order.cloningDates.labelSentAt) : null,
          clientPieceReceivedAt: order.cloningDates && order.cloningDates.clientPieceReceivedAt ? formatDateHeure(order.cloningDates.clientPieceReceivedAt) : null,
          cloningStartedAt: order.cloningDates && order.cloningDates.cloningStartedAt ? formatDateHeure(order.cloningDates.cloningStartedAt) : null,
          cloningCompletedAt: order.cloningDates && order.cloningDates.cloningCompletedAt ? formatDateHeure(order.cloningDates.cloningCompletedAt) : null,
          shippedToClientAt: order.cloningDates && order.cloningDates.shippedToClientAt ? formatDateHeure(order.cloningDates.shippedToClientAt) : null,
        },
        cloningTracking: order.cloningTracking || { carrier: '', trackingNumber: '', trackingUrl: '' },
        cloningFailureNote: order.cloningFailureNote || '',
        cloningLabel: (() => {
          // Check direct documents first
          const docs = Array.isArray(order.documents) ? order.documents : [];
          const labelDoc = docs.find(d => d && d.docType === 'recuperation_clonage' && d.storedPath);
          if (labelDoc) {
            return {
              originalName: labelDoc.originalName || 'Étiquette de récupération.pdf',
              url: `/compte/commandes/${encodeURIComponent(String(order._id))}/documents/${encodeURIComponent(String(labelDoc._id))}`,
              uploadedAt: labelDoc.uploadedAt ? formatDateHeure(labelDoc.uploadedAt) : null,
            };
          }
          // Fallback: check shipments with label "Récupération clonage"
          const shipments = Array.isArray(order.shipments) ? order.shipments : [];
          const shipment = shipments.find(s => s && s.label && (s.label.toLowerCase().includes('cupération clonage') || s.label.toLowerCase().includes('recuperation clonage')) && s.document && s.document.storedPath);
          if (shipment) {
            return {
              originalName: shipment.document.originalName || 'Étiquette de récupération.pdf',
              url: `/compte/commandes/${encodeURIComponent(String(order._id))}/shipment-doc/${encodeURIComponent(String(shipment._id))}`,
              uploadedAt: shipment.document.uploadedAt ? formatDateHeure(shipment.document.uploadedAt) : (shipment.createdAt ? formatDateHeure(shipment.createdAt) : null),
            };
          }
          return null;
        })(),
        returnLabel: (() => {
          const docs = Array.isArray(order.documents) ? order.documents : [];
          const labelDoc = docs.find(d => d && d.docType === 'bon_retour' && d.storedPath);
          if (!labelDoc) return null;
          return {
            originalName: labelDoc.originalName || 'Bon de retour.pdf',
            url: `/compte/commandes/${encodeURIComponent(String(order._id))}/documents/${encodeURIComponent(String(labelDoc._id))}`,
            uploadedAt: labelDoc.uploadedAt ? formatDateHeure(labelDoc.uploadedAt) : null,
          };
        })(),
        shippingLabel: (() => {
          const docs = Array.isArray(order.documents) ? order.documents : [];
          const labelDoc = docs.find(d => d && d.docType === 'etiquette_envoi' && d.storedPath);
          if (!labelDoc) return null;
          return {
            originalName: labelDoc.originalName || 'Étiquette d\'envoi.pdf',
            url: `/compte/commandes/${encodeURIComponent(String(order._id))}/documents/${encodeURIComponent(String(labelDoc._id))}`,
            uploadedAt: labelDoc.uploadedAt ? formatDateHeure(labelDoc.uploadedAt) : null,
          };
        })(),
        total: formatEuro(totalCents),
        totalCents,
        ht: formatEuro(htCents),
        htCents,
        vat: formatEuro(vatCents),
        vatCents,
        horsTaxe,
        exportUk: !!(order.vat && order.vat.export),
        itemsSubtotal: formatEuro(itemsSubtotalCents),
        itemsSubtotalCents,
        clientDiscountPercent: Number.isFinite(order.clientDiscountPercent) ? order.clientDiscountPercent : 0,
        clientDiscountCents,
        promoCode: typeof order.promoCode === 'string' ? order.promoCode : '',
        promoDiscountCents,
        itemsTotalAfterDiscount: formatEuro(itemsTotalAfterDiscountCents),
        itemsTotalAfterDiscountCents,
        shippingCost: formatEuro(shippingCostCents),
        shippingCostCents,
        // Ligne « Consigne (hors TVA) » des totaux : sans elle, ils ne tombaient pas juste.
        consigneCharged: formatEuro(consigneChargedCents),
        consigneChargedCents,
        currency: order.currency || 'EUR',
        shippingMethod: order.shippingMethod || 'domicile',
        shippingMethodLabel: texteCommande(lang, formatShippingMethod(order.shippingMethod)),
        shippingAddress: order.shippingAddress,
        billingAddress: order.billingAddress,
        consigne,
        items: Array.isArray(order.items)
          ? order.items.map((it) => {
              const pid = it && it.productId ? String(it.productId) : '';
              const p = pid ? productMap.get(pid) : null;
              const brandRaw = p && typeof p.brand === 'string' ? p.brand.trim() : '';
              const compatBrand = p && Array.isArray(p.compatibility) && p.compatibility[0] && p.compatibility[0].make
                ? String(p.compatibility[0].make).trim()
                : '';
              return {
                productId: pid,
                imageUrl: p && p.imageUrl ? p.imageUrl : '',
                inStock: p && typeof p.inStock === 'boolean' ? p.inStock : null,
                name: nomAffiche(pid, it.name),
                sku: it.sku,
                brand: brandRaw || compatBrand,
                category: p && typeof p.category === 'string' ? p.category : '',
                optionsSummary: it && typeof it.optionsSummary === 'string' ? it.optionsSummary : '',
                unitPrice: formatEuro(it.unitPriceCents),
                unitPriceCents: it.unitPriceCents,
                quantity: it.quantity,
                lineTotal: formatEuro(it.lineTotalCents),
                lineTotalCents: it.lineTotalCents,
              };
            })
          : [],
      },
      firePurchase,
    });
  } catch (err) {
    return next(err);
  }
}

async function getOrderInvoicePdf(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;
    const { orderId } = req.params;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).send('Facture indisponible');
    }

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    let order = await Order.findOne({ _id: orderId, userId: sessionUser._id }).lean();
    if (!order) {
      return res.status(404).render('errors/404', { title: `Page introuvable - ${brand.NAME}` });
    }

    const isPaid = getTrimmedString(order.paymentStatus).toLowerCase() === 'paid';
    if (!isPaid) {
      return res.status(403).send('Facture non disponible');
    }

    await ensureInvoiceIssuedForPaidOrder(order._id);
    order = await Order.findById(order._id).lean();

    const user = await User.findById(order.userId).select('_id email firstName lastName companyName siret accountType').lean();

    const buffer = await buildOrderInvoicePdfBuffer({ order, user });
    if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) {
      return res.status(500).send('Facture indisponible');
    }

    const invoiceNumber = order && order.invoice && typeof order.invoice.number === 'string' ? order.invoice.number.trim() : '';
    const filename = invoiceNumber ? `Facture-${invoiceNumber}.pdf` : `Facture-${order.number}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename=\"${filename}\"`);
    return res.send(buffer);
  } catch (err) {
    return next(err);
  }
}

function formatPrettyDateFR(value, lang = 'fr') {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const raw = d.toLocaleDateString(require('../config/langues').localeIntl(lang), {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
  });
  return capitalizeFirst(raw);
}

function formatTimelineTimeLabel(value, lang = 'fr') {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  if (lang === 'en') {
    const auj = new Date();
    auj.setHours(0, 0, 0, 0);
    const jour = new Date(d);
    jour.setHours(0, 0, 0, 0);
    const ecart = Math.round((auj.getTime() - jour.getTime()) / (24 * 60 * 60 * 1000));
    const heure = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    if (ecart === 0) return `${heure} - Today`;
    if (ecart === 1) return `${heure} - Yesterday`;
    return `${heure} - ${d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })}`;
  }
  if (lang === 'de') {
    /* Suivi de commande allemand (bouton « Sendung verfolgen ») : dates et
       « Aujourd'hui / Hier » restaient en français. */
    const auj = new Date();
    auj.setHours(0, 0, 0, 0);
    const jour = new Date(d);
    jour.setHours(0, 0, 0, 0);
    const ecart = Math.round((auj.getTime() - jour.getTime()) / (24 * 60 * 60 * 1000));
    const heure = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    if (ecart === 0) return `${heure} Uhr - Heute`;
    if (ecart === 1) return `${heure} Uhr - Gestern`;
    return `${heure} Uhr - ${d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })}`;
  }

  const now = new Date();
  const startToday = new Date(now);
  startToday.setHours(0, 0, 0, 0);

  const startDate = new Date(d);
  startDate.setHours(0, 0, 0, 0);

  const diffDays = Math.round((startToday.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000));

  const time = d.toLocaleTimeString('fr-FR', {
    hour: '2-digit',
    minute: '2-digit',
  });

  if (diffDays === 0) return `${time} - Aujourd'hui`;
  if (diffDays === 1) return `${time} - Hier`;

  const date = d.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  return `${time} - ${date}`;
}

function getTrackingUiForStatus(status) {
  switch (status) {
    case 'delivered':
    case 'completed':
      return {
        statusLabel: 'Livrée',
        statusBadgeClass: 'bg-green-50 text-green-700',
        statusDotClass: 'bg-green-600',
        statusDotPulse: false,
        activeStepIndex: 3,
        progressWidthClass: 'w-[100%]',
      };
    case 'shipped':
      return {
        statusLabel: "En cours d'acheminement",
        statusBadgeClass: 'bg-blue-50 text-blue-600',
        statusDotClass: 'bg-blue-600',
        statusDotPulse: true,
        activeStepIndex: 2,
        progressWidthClass: 'w-[66.66%]',
      };
    case 'paid':
    case 'processing':
    case 'label_created':
      // « Étiquette créée » est une distinction INTERNE (bordereau imprimé mais
      // colis pas encore remis au transporteur) : côté client, on reste sur
      // « En préparation » tant que le départ réel n'est pas confirmé.
      return {
        statusLabel: 'En préparation',
        statusBadgeClass: 'bg-amber-50 text-amber-800',
        statusDotClass: 'bg-amber-600',
        statusDotPulse: true,
        activeStepIndex: 1,
        progressWidthClass: 'w-[33.33%]',
      };
    case 'cancelled':
      return {
        statusLabel: 'Annulée',
        statusBadgeClass: 'bg-red-50 text-red-700',
        statusDotClass: 'bg-red-600',
        statusDotPulse: false,
        activeStepIndex: 0,
        progressWidthClass: 'w-[0%]',
      };
    case 'refunded':
      return {
        statusLabel: 'Remboursée',
        statusBadgeClass: 'bg-slate-100 text-slate-700',
        statusDotClass: 'bg-slate-600',
        statusDotPulse: false,
        activeStepIndex: 0,
        progressWidthClass: 'w-[0%]',
      };
    case 'pending_payment':
    default:
      return {
        statusLabel: 'En attente',
        statusBadgeClass: 'bg-amber-50 text-amber-800',
        statusDotClass: 'bg-amber-600',
        statusDotPulse: true,
        activeStepIndex: 0,
        progressWidthClass: 'w-[0%]',
      };
  }
}

function getTimelineTitleForStatus(status) {
  switch (status) {
    case 'delivered':
      return 'Commande livrée';
    case 'completed':
      return 'Commande terminée';
    case 'shipped':
      return 'Commande expédiée';
    case 'paid':
      return 'Paiement accepté';
    case 'label_created':
    case 'processing':
      return 'Commande en préparation';
    case 'cancelled':
      return 'Commande annulée';
    case 'refunded':
      return 'Commande remboursée';
    case 'pending_payment':
    default:
      return 'Commande créée';
  }
}

function getTrackingUiForParcelStatusCode(statusCode, fallbackOrderStatus) {
  const code = Number.isFinite(statusCode) ? statusCode : null;

  if (code === 0) return getTrackingUiForStatus('delivered');

  if (code === 4) {
    return {
      statusLabel: 'En livraison',
      statusBadgeClass: 'bg-blue-50 text-blue-600',
      statusDotClass: 'bg-blue-600',
      statusDotPulse: true,
      activeStepIndex: 2,
      progressWidthClass: 'w-[66.66%]',
    };
  }

  if (code === 2 || code === 3) {
    return getTrackingUiForStatus('shipped');
  }

  if (code === 8) {
    return getTrackingUiForStatus('processing');
  }

  if (code === 6 || code === 7) {
    return {
      statusLabel: 'Incident de livraison',
      statusBadgeClass: 'bg-red-50 text-red-700',
      statusDotClass: 'bg-red-600',
      statusDotPulse: true,
      activeStepIndex: 2,
      progressWidthClass: 'w-[66.66%]',
    };
  }

  if (code === 5) {
    return {
      statusLabel: 'Suivi introuvable',
      statusBadgeClass: 'bg-amber-50 text-amber-800',
      statusDotClass: 'bg-amber-600',
      statusDotPulse: true,
      activeStepIndex: 2,
      progressWidthClass: 'w-[66.66%]',
    };
  }

  return getTrackingUiForStatus(fallbackOrderStatus);
}

function getEpochMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  if (num > 10_000_000_000) return num;
  return num * 1000;
}

function parseParcelEventDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (!Number.isNaN(d.getTime())) return d;

  if (typeof value === 'string') {
    const isoLike = value.trim().replace(' ', 'T');
    const d2 = new Date(isoLike);
    if (!Number.isNaN(d2.getTime())) return d2;
  }

  return null;
}

async function getOrderTrackingPage(req, res, next) {
  try {
    /* Ouverte par « Sendung verfolgen » depuis la commande allemande : elle était
       entièrement en français. Les libellés restent produits en français plus
       bas (ils pilotent aussi l'état de la frise) et sont traduits à la sortie
       par texteCommande. */
    const lang = applyCheckoutLocale(req, res);
    const formatDateHeure = lang === 'de' ? formatDateTimeDE : (lang === 'en' ? formatDateTimeEN : formatDateTimeFR);
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;
    const { orderId } = req.params;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('account/order-tracking', {
        title: `${traduire(lang, 'account.trackingTitleGeneric')} - ${brand.NAME}`,
        dbConnected,
        order: null,
        tracking: null,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).render('errors/404', {
        title: traduire(lang, 'error.404.title'),
      });
    }

    const order = await Order.findOne({ _id: orderId, userId: sessionUser._id }).lean();
    if (!order) {
      return res.status(404).render('errors/404', {
        title: traduire(lang, 'error.404.title'),
      });
    }

    const productMap = new Map();

    if (Array.isArray(order.items)) {
      const productIds = order.items
        .map((it) => (it && it.productId ? String(it.productId) : null))
        .filter(Boolean);

      const validProductIds = productIds.filter((id) => mongoose.Types.ObjectId.isValid(id));

      if (validProductIds.length) {
        const products = await Product.find({ _id: { $in: validProductIds } })
          .select('_id name imageUrl localizations.de.name localizations.de.translatedAt localizations.en.name localizations.en.translatedAt')
          .lean();

        for (const p of products) {
          productMap.set(String(p._id), p);
        }
      }

      for (const p of demoProducts) {
        if (!productMap.has(String(p._id))) {
          productMap.set(String(p._id), p);
        }
      }
    }

    const itemsCount = Array.isArray(order.items)
      ? order.items.reduce((sum, it) => sum + (Number(it && it.quantity) || 0), 0)
      : 0;

    const shippingCostCents = Number.isFinite(order.shippingCostCents) ? order.shippingCostCents : 0;
    const itemsSubtotalCents = Array.isArray(order.items)
      ? order.items.reduce((sum, it) => {
          if (!it || !Number.isFinite(it.lineTotalCents)) return sum;
          return sum + it.lineTotalCents;
        }, 0)
      : 0;

    const totalCents = Number.isFinite(order.totalCents)
      ? order.totalCents
      : itemsSubtotalCents + shippingCostCents;

    const shipments = Array.isArray(order.shipments) ? order.shipments.filter(Boolean) : [];
    const shipmentsSorted = shipments
      .slice()
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const lastShipment = shipmentsSorted[0] || null;

    const track17ApiKey = typeof process.env.TRACK17_API_KEY === 'string'
      ? process.env.TRACK17_API_KEY.trim()
      : '';

    let trackingDelivery = null;
    let trackingErrorMessage = '';
    const isProd = process.env.NODE_ENV === 'production';

    const track17EnabledRaw = typeof process.env.TRACK17_ENABLED === 'string'
      ? process.env.TRACK17_ENABLED.trim().toLowerCase()
      : '';

    let track17Enabled = isProd;
    if (track17EnabledRaw) {
      track17Enabled = ['1', 'true', 'yes', 'on'].includes(track17EnabledRaw);
    }

    if (!track17Enabled && lastShipment && lastShipment.trackingNumber) {
      trackingErrorMessage = isProd
        ? 'Le suivi transporteur est temporairement indisponible.'
        : "Le suivi transporteur avancé n'est pas disponible en local.";
    } else if (track17Enabled && track17ApiKey && lastShipment && lastShipment.trackingNumber) {
      try {
        const trackingNumber = lastShipment.trackingNumber;
        trackingDelivery = await track17.getTrackingByNumber(track17ApiKey, trackingNumber);

        if (!trackingDelivery) {
          trackingErrorMessage =
            "Le transporteur n'a pas encore fourni d'informations de suivi. Réessayez un peu plus tard.";
        }
      } catch (err) {
        const rawMessage = err && err.message ? String(err.message) : '';
        trackingErrorMessage = rawMessage || 'Impossible de récupérer le suivi transporteur.';
      }
    } else if (track17Enabled && track17ApiKey && (!lastShipment || !lastShipment.trackingNumber)) {
      trackingErrorMessage = 'Aucun numéro de suivi n’est renseigné pour cette commande.';
    } else if (track17Enabled && !track17ApiKey && lastShipment && lastShipment.trackingNumber) {
      trackingErrorMessage = isProd
        ? 'Le suivi transporteur est temporairement indisponible.'
        : 'Clé 17Track manquante : configurez TRACK17_API_KEY dans le fichier .env.';
    }

    let carrierTrackingUrl = '';
    if (lastShipment && lastShipment.trackingNumber) {
      carrierTrackingUrl = trackingLinks.buildCarrierTrackingUrl(lastShipment.carrier, lastShipment.trackingNumber);
    }

    const ui = trackingDelivery
      ? getTrackingUiForParcelStatusCode(trackingDelivery.status_code, order.status)
      : getTrackingUiForStatus(order.status);

    // Steps depend on order type
    let baseSteps;
    let activeStepOverride = null;
    const isCloning = order.orderType === 'exchange_cloning' || order.orderType === 'standalone_cloning';
    const isStandaloneCloning = order.orderType === 'standalone_cloning';

    if (isCloning) {
      baseSteps = [
        { label: 'Validée', icon: 'check' },
        { label: 'Étiquette envoyée', icon: 'mail' },
        { label: 'Pièce en transit', icon: 'package_2' },
        { label: 'Pièce reçue', icon: 'inventory_2' },
        { label: 'Clonage', icon: 'memory' },
        { label: 'Expédiée', icon: 'local_shipping' },
        { label: 'Livrée', icon: 'task_alt' },
      ];
      const cs = order.cloningStatus || 'pending_label';
      const st = order.status || 'pending_payment';
      if (st === 'delivered' || st === 'completed') activeStepOverride = 6;
      else if (st === 'shipped') activeStepOverride = 5;
      else if (cs === 'cloning_done') activeStepOverride = 5;
      else if (cs === 'cloning_in_progress' || cs === 'cloning_failed') activeStepOverride = 4;
      else if (cs === 'client_piece_received') activeStepOverride = 3;
      else if (cs === 'client_piece_in_transit') activeStepOverride = 2;
      else if (cs === 'label_sent') activeStepOverride = 1;
      else activeStepOverride = 0;
    } else {
      baseSteps = [
        { label: 'Validée', icon: 'check' },
        { label: 'Préparation', icon: 'inventory_2' },
        { label: 'En livraison', icon: 'local_shipping' },
        { label: 'Livrée', icon: 'task_alt' },
      ];
    }

    const isDeliveredUi =
      ui.statusLabel === 'Livrée' ||
      ui.progressWidthClass === 'w-[100%]' ||
      (trackingDelivery && trackingDelivery.status_code === 0) ||
      (isCloning && activeStepOverride === 6);

    const effectiveActiveIdx = activeStepOverride !== null ? activeStepOverride : ui.activeStepIndex;

    const steps = baseSteps.map((s, idx) => {
      if (isDeliveredUi) {
        return { ...s, state: 'completed' };
      }

      if (idx < effectiveActiveIdx) return { ...s, state: 'completed' };
      if (idx === effectiveActiveIdx) {
        // Mark cloning_failed step as error
        if (isCloning && order.cloningStatus === 'cloning_failed' && idx === 4) return { ...s, state: 'error' };
        return { ...s, state: 'active' };
      }
      return { ...s, state: '' };
    });

    const carrierTimeline = [];
    const orderTimeline = [];

    const parcelEvents = trackingDelivery && Array.isArray(trackingDelivery.events) ? trackingDelivery.events : [];
    if (trackingDelivery && parcelEvents.length === 0 && !trackingErrorMessage) {
      trackingErrorMessage =
        "Le transporteur n'a pas encore fourni d'informations de suivi. Réessayez un peu plus tard.";
    }
    const carrierMilestones = new Map();
    const upsertCarrierMilestone = (key, item) => {
      if (!key || !item) return;
      const existing = carrierMilestones.get(key);
      if (!existing || (item.sortTime || 0) > (existing.sortTime || 0)) {
        carrierMilestones.set(key, item);
      }
    };

    const carrierTitleByKey = {
      delivered: 'Livré',
      out_for_delivery: 'En cours de livraison',
      delivery_attempt: 'Tentative de livraison',
      delivery_issue: 'Incident de livraison',
      picked_up: 'Pris en charge par le transporteur',
      in_transit: 'En transit',
      info_received: 'Informations d’expédition reçues',
    };

    for (const ev of parcelEvents) {
      if (!ev || !ev.event) continue;
      const dateObj = parseParcelEventDate(ev.date);
      const sortTime = dateObj ? dateObj.getTime() : 0;

      const descParts = [];
      if (ev.location) descParts.push(String(ev.location));
      if (ev.additional) descParts.push(String(ev.additional));

      const title = String(ev.event);
      const normalized = title.toLowerCase();

      let key = '';
      if (normalized.includes('livr')) key = 'delivered';
      else if (normalized.includes('en cours de livraison')) key = 'out_for_delivery';
      else if (normalized.includes('tentative')) key = 'delivery_attempt';
      else if (normalized.includes('incident')) key = 'delivery_issue';
      else if (normalized.includes('pris en charge')) key = 'picked_up';
      else if (normalized.includes('en transit') || normalized.includes('centre de tri') || normalized.includes('traitement')) {
        key = 'in_transit';
      } else if (normalized.includes('étiquette') || normalized.includes("informations d’expédition")) {
        key = 'info_received';
      }

      if (!key) continue;

      const milestoneTitle = carrierTitleByKey[key] || title;
      const descriptionParts = [];
      if (milestoneTitle !== title && title) descriptionParts.push(title);
      if (descParts.length) descriptionParts.push(descParts.join(' • '));

      upsertCarrierMilestone(key, {
        sortTime,
        title: milestoneTitle,
        description: descriptionParts.length ? descriptionParts.join(' • ') : '',
        timeLabel: dateObj ? formatTimelineTimeLabel(dateObj, lang) : (ev.date ? String(ev.date) : '—'),
      });
    }

    for (const item of carrierMilestones.values()) {
      carrierTimeline.push(item);
    }

    carrierTimeline.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));

    if (Array.isArray(order.statusHistory)) {
      for (const h of order.statusHistory) {
        if (!h || !h.changedAt) continue;
        const d = new Date(h.changedAt);
        orderTimeline.push({
          sortTime: Number.isNaN(d.getTime()) ? 0 : d.getTime(),
          title: getTimelineTitleForStatus(h.status),
          description: '',
          timeLabel: formatTimelineTimeLabel(h.changedAt, lang),
        });
      }
    }

    // Add clonage events to order timeline
    if (isCloning) {
      const cd = order.cloningDates || {};
      if (cd.labelSentAt) {
        orderTimeline.push({ sortTime: new Date(cd.labelSentAt).getTime(), title: 'Étiquette de récupération envoyée', description: '', timeLabel: formatTimelineTimeLabel(cd.labelSentAt, lang) });
      }
      if (cd.clientPieceReceivedAt) {
        orderTimeline.push({ sortTime: new Date(cd.clientPieceReceivedAt).getTime(), title: 'Votre pièce a été reçue par nos ateliers', description: '', timeLabel: formatTimelineTimeLabel(cd.clientPieceReceivedAt, lang) });
      }
      if (cd.cloningStartedAt) {
        orderTimeline.push({ sortTime: new Date(cd.cloningStartedAt).getTime(), title: 'Clonage/programmation démarré', description: '', timeLabel: formatTimelineTimeLabel(cd.cloningStartedAt, lang) });
      }
      if (cd.cloningCompletedAt) {
        const isFailed = order.cloningStatus === 'cloning_failed';
        orderTimeline.push({ sortTime: new Date(cd.cloningCompletedAt).getTime(), title: isFailed ? 'Problème détecté lors du clonage' : 'Clonage terminé avec succès', description: '', timeLabel: formatTimelineTimeLabel(cd.cloningCompletedAt, lang) });
      }
      if (cd.shippedToClientAt) {
        orderTimeline.push({ sortTime: new Date(cd.shippedToClientAt).getTime(), title: 'Pièce clonée expédiée', description: '', timeLabel: formatTimelineTimeLabel(cd.shippedToClientAt, lang) });
      }
    }

    orderTimeline.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));

    const lastUpdateLabel = carrierTimeline.length
      ? carrierTimeline[0].title
      : (orderTimeline.length ? orderTimeline[0].title : '—');

    let estimatedDateLabel = '—';
    let estimatedTimeLabel = '';

    const parcelExpectedMs = trackingDelivery && trackingDelivery.timestamp_expected
      ? getEpochMs(trackingDelivery.timestamp_expected)
      : null;
    const parcelExpectedEndMs = trackingDelivery && trackingDelivery.timestamp_expected_end
      ? getEpochMs(trackingDelivery.timestamp_expected_end)
      : null;

    if (parcelExpectedMs) {
      estimatedDateLabel = formatPrettyDateFR(new Date(parcelExpectedMs), lang);
      if (parcelExpectedEndMs && parcelExpectedEndMs > parcelExpectedMs) {
        const localeHeure = require('../config/langues').localeIntl(lang);
        const start = new Date(parcelExpectedMs).toLocaleTimeString(localeHeure, { hour: '2-digit', minute: '2-digit' });
        const end = new Date(parcelExpectedEndMs).toLocaleTimeString(localeHeure, { hour: '2-digit', minute: '2-digit' });
        estimatedTimeLabel = `${start} - ${end}`;
      }
    } else if (order.status === 'cancelled' || order.status === 'refunded') {
      estimatedDateLabel = '—';
    } else if (order.status === 'delivered' || order.status === 'completed') {
      const delivered = Array.isArray(order.statusHistory)
        ? order.statusHistory.find((h) => h && (h.status === 'delivered' || h.status === 'completed') && h.changedAt)
        : null;
      estimatedDateLabel = delivered ? formatPrettyDateFR(delivered.changedAt, lang) : texteCommande(lang, 'Livrée');
    } else {
      /* Le transporteur n'a pas (encore) donné de date : on n'en INVENTE plus.
         C'était `createdAt + 3 jours CALENDAIRES` — une commande du jeudi
         annonçait une livraison le dimanche, une commande ancienne une date
         déjà passée, et rien ne tenait compte du pays. Le tunnel, lui, promet
         « Zustellung 2–4 Werktage nach Versand » pour l'Allemagne : deux pages
         du même compte se contredisaient. On affiche donc le délai réel de la
         ZONE de livraison, avec les MÊMES clés que getShippingMethods et que
         le bandeau « expédiée » de la page commande. */
      if (order.shippingMethod === 'retrait') {
        estimatedDateLabel = traduire(lang, 'shipping.pickupDesc');
      } else {
        estimatedDateLabel = traduire(lang, cleDelaiLivraison(order.shippingAddress || {}));
        /* Tant que le colis n'est pas parti, le délai court à partir du départ :
           on le dit, plutôt que de laisser croire à une date ferme. */
        if (order.status !== 'shipped') {
          estimatedTimeLabel = texteCommande(lang, 'Après expédition de votre commande');
        }
      }
    }

    // Dynamic progress width based on actual steps
    const totalSteps = baseSteps.length;
    const dynamicProgressPercent = Math.min(100, Math.round((effectiveActiveIdx / (totalSteps - 1)) * 100));
    const dynamicProgressWidth = isCloning ? `w-[${dynamicProgressPercent}%]` : ui.progressWidthClass;

    return res.render('account/order-tracking', {
      title: `${traduire(lang, 'account.trackingTitle', { number: order.number })} - ${brand.NAME}`,
      dbConnected,
      order: {
        id: String(order._id),
        number: order.number,
        total: formatEuro(totalCents),
        itemsCount,
        statusKey: order.status,
        orderType: order.orderType || 'standard',
        cloningStatus: order.cloningStatus || null,
        cloningDates: {
          labelSentAt: order.cloningDates && order.cloningDates.labelSentAt ? formatDateHeure(order.cloningDates.labelSentAt) : null,
          clientPieceReceivedAt: order.cloningDates && order.cloningDates.clientPieceReceivedAt ? formatDateHeure(order.cloningDates.clientPieceReceivedAt) : null,
          cloningStartedAt: order.cloningDates && order.cloningDates.cloningStartedAt ? formatDateHeure(order.cloningDates.cloningStartedAt) : null,
          cloningCompletedAt: order.cloningDates && order.cloningDates.cloningCompletedAt ? formatDateHeure(order.cloningDates.cloningCompletedAt) : null,
          shippedToClientAt: order.cloningDates && order.cloningDates.shippedToClientAt ? formatDateHeure(order.cloningDates.shippedToClientAt) : null,
        },
        cloningTracking: order.cloningTracking || { carrier: '', trackingNumber: '', trackingUrl: '' },
        cloningFailureNote: order.cloningFailureNote || '',
        shippingAddress: order.shippingAddress,
        shippingMethod: order.shippingMethod || 'domicile',
        shippingMethodLabel: texteCommande(lang, formatShippingMethod(order.shippingMethod)),
        items: Array.isArray(order.items)
          ? order.items.map((it) => {
              const pid = it && it.productId ? String(it.productId) : '';
              const p = pid ? productMap.get(pid) : null;
              return {
                name: (productI18n.isSupportedLang(lang) && p ? productI18n.localizeProduct(p, lang).name : '') || it.name,
                quantity: it.quantity,
                unitPrice: formatEuro(it.unitPriceCents),
                optionsSummary: it && typeof it.optionsSummary === 'string' ? it.optionsSummary : '',
                imageUrl: p && p.imageUrl ? p.imageUrl : '',
              };
            })
          : [],
      },
      tracking: {
        statusLabel: texteCommande(lang, ui.statusLabel),
        statusBadgeClass: ui.statusBadgeClass,
        statusDotClass: ui.statusDotClass,
        statusDotPulse: ui.statusDotPulse,
        parcelErrorMessage: texteCommande(lang, trackingErrorMessage),
        carrierTrackingUrl,
        estimatedDateLabel,
        estimatedTimeLabel,
        progressWidthClass: dynamicProgressWidth,
        steps: steps.map((st) => ({ ...st, label: texteCommande(lang, st.label) })),
        lastUpdateLabel: texteCommande(lang, lastUpdateLabel),
        carrierTimeline: carrierTimeline.map((t) => ({
          title: texteCommande(lang, t.title),
          description: t.description,
          timeLabel: t.timeLabel,
        })),
        orderTimeline: orderTimeline.map((t) => ({
          title: texteCommande(lang, t.title),
          description: t.description,
          timeLabel: t.timeLabel,
        })),
        timeline: carrierTimeline.map((t) => ({
          title: texteCommande(lang, t.title),
          description: t.description,
          timeLabel: t.timeLabel,
        })),
        trackingNumber: lastShipment && lastShipment.trackingNumber ? lastShipment.trackingNumber : '',
        trackingCarrier: lastShipment && lastShipment.carrier ? lastShipment.carrier : '',
        shippingSubtitle: texteCommande(lang, formatShippingMethod(order.shippingMethod)),
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function postRepurchaseOrder(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;
    const { orderId } = req.params;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('errors/500', {
        title: `Erreur - ${brand.NAME}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).render('errors/404', {
        title: `Page introuvable - ${brand.NAME}`,
      });
    }

    const order = await Order.findOne({ _id: orderId, userId: sessionUser._id }).lean();

    if (!order || !Array.isArray(order.items) || order.items.length === 0) {
      return res.redirect('/panier');
    }

    const cart = getCart(req);

    for (const it of order.items) {
      const pid = it && it.productId ? String(it.productId) : '';
      const qty = it && Number.isFinite(it.quantity) ? it.quantity : 1;
      const selection = it && it.optionsSelection && typeof it.optionsSelection === 'object' ? it.optionsSelection : {};

      if (!pid) continue;

      const { lineId } = productOptions.buildCartLineId(pid, selection);

      if (!cart.items[lineId]) {
        cart.items[lineId] = {
          lineId,
          productId: pid,
          quantity: 0,
          optionsSelection: selection,
          optionsSummary: it && typeof it.optionsSummary === 'string' ? it.optionsSummary : '',
        };
      }

      const currentQty = Number.isFinite(cart.items[lineId].quantity) ? cart.items[lineId].quantity : 0;
      cart.items[lineId].quantity = Math.min(currentQty + qty, 99);
    }

    return res.redirect('/panier');
  } catch (err) {
    return next(err);
  }
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

function hashPassword(password, salt) {
  if (typeof password !== 'string' || password.length === 0) return '';
  if (typeof salt !== 'string' || salt.length === 0) return '';
  return crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
}

function toFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;

    const normalized = trimmed
      .replace(/\s+/g, '')
      .replace(/€/g, '')
      .replace(',', '.');
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function getOrderTotalCents(order) {
  const shippingCostCents = toFiniteNumber(order && order.shippingCostCents) ?? 0;

  const fallbackItemsSubtotalCents = Array.isArray(order && order.items)
    ? order.items.reduce((sum, it) => {
        const lineTotalCents = toFiniteNumber(it && it.lineTotalCents);
        return sum + (lineTotalCents ?? 0);
      }, 0)
    : 0;

  const itemsSubtotalCents = toFiniteNumber(order && order.itemsSubtotalCents) ?? fallbackItemsSubtotalCents;
  const clientDiscountCents = toFiniteNumber(order && order.clientDiscountCents) ?? 0;
  const promoDiscountCents = toFiniteNumber(order && order.promoDiscountCents) ?? 0;
  const itemsTotalAfterDiscountCents = toFiniteNumber(order && order.itemsTotalAfterDiscountCents)
    ?? Math.max(0, itemsSubtotalCents - clientDiscountCents - promoDiscountCents);

  return toFiniteNumber(order && order.totalCents) ?? (itemsTotalAfterDiscountCents + shippingCostCents);
}

function getInvoiceDisplayDate(order) {
  const createdAt = order && order.createdAt ? new Date(order.createdAt) : null;
  if (createdAt && !Number.isNaN(createdAt.getTime())) return createdAt;

  const issuedAt = order && order.invoice && order.invoice.issuedAt ? new Date(order.invoice.issuedAt) : null;
  if (issuedAt && !Number.isNaN(issuedAt.getTime())) return issuedAt;

  return null;
}

function formatEuro(totalCents) {
  const n = toFiniteNumber(totalCents);
  if (!Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('fr-FR', {
    style: 'currency',
    currency: 'EUR',
  }).format(n / 100);
}

function formatDateFR(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';

  return d.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function capitalizeFirst(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatOrderListDate(value, locale = 'fr-FR') {
  if (!value) return { line1: '—', line2: '' };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { line1: '—', line2: '' };

  const brut = d.toLocaleDateString(locale, {
    day: '2-digit',
    month: 'short',
  });
  /* En français, on retire le point d'abréviation du mois (« 17 sept »). En
     allemand, le PREMIER point est celui du jour ordinal (« 17. Sept. ») : le
     retirer donnait « 17 Sept. ». */
  const line1 = capitalizeFirst(locale === 'de-DE' ? brut : brut.replace('.', ''));

  const line2 = String(d.getFullYear());
  return { line1, line2 };
}

function getStatusBadge(status) {
  switch (status) {
    case 'shipped':
      return { label: 'Expédiée', className: 'bg-blue-50 text-blue-700' };
    case 'delivered':
      return { label: 'Livrée', className: 'bg-green-50 text-green-700' };
    case 'completed':
      return { label: 'Terminée', className: 'bg-green-50 text-green-700' };
    case 'cancelled':
      return { label: 'Annulée', className: 'bg-red-50 text-red-700' };
    case 'refunded':
      return { label: 'Remboursée', className: 'bg-slate-100 text-slate-700' };
    case 'paid':
      return { label: 'Payée', className: 'bg-emerald-50 text-emerald-700' };
    case 'label_created':
    case 'processing':
      return { label: 'En préparation', className: 'bg-amber-50 text-amber-800' };
    case 'pending_payment':
      return { label: 'Paiement en attente', className: 'bg-orange-50 text-orange-700' };
    default:
      return { label: 'En attente', className: 'bg-amber-50 text-amber-800' };
  }
}

function formatDateTimeFR(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';

  const date = d.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });

  const time = d.toLocaleTimeString('fr-FR', {
    hour: '2-digit',
    minute: '2-digit',
  });

  return `${date} à ${time}`;
}

function formatDateDE(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';

  return d.toLocaleDateString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function formatDateEN(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function formatDateTimeEN(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return `${date}, ${time}`;
}

function formatDateTimeDE(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';

  const date = d.toLocaleDateString('de-DE', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });

  const time = d.toLocaleTimeString('de-DE', {
    hour: '2-digit',
    minute: '2-digit',
  });

  return `${date}, ${time} Uhr`;
}

/* Textes des pages commande pour un client allemand (confirmation après
   paiement, liste des commandes). Les libellés restent produits en français
   par les fonctions ci-dessous — utilisées aussi ailleurs — et sont traduits
   ici, à la sortie. Un texte absent de la table reste en français. */
const TEXTES_COMMANDE_DE = {
  // Statuts courts (liste, badge)
  'Paiement en attente': 'Zahlung ausstehend',
  'Payée': 'Bezahlt',
  'En préparation': 'In Bearbeitung',
  'Expédiée': 'Versendet',
  'Livrée': 'Zugestellt',
  'Terminée': 'Abgeschlossen',
  'Annulée': 'Storniert',
  'Remboursée': 'Erstattet',
  'En attente': 'Ausstehend',
  // Mode de livraison
  'Retrait magasin': 'Abholung',
  'Livraison à domicile': 'Lieferung nach Hause',
  // Bandeau de statut — commandes standard
  "Votre commande est en cours d'expédition": 'Ihre Bestellung ist unterwegs',
  // Repli seulement (sans adresse) : le bandeau suit sinon le pays de livraison.
  'Livraison prévue sous 2-3 jours ouvrés.': 'Zustellung voraussichtlich in 2–3 Werktagen.',
  'Votre commande est validée': 'Ihre Bestellung ist bestätigt',
  'Nous préparons votre colis.': 'Wir bereiten Ihr Paket vor.',
  'Votre commande a été livrée': 'Ihre Bestellung wurde zugestellt',
  'Merci pour votre commande.': 'Vielen Dank für Ihre Bestellung.',
  'Commande terminée': 'Bestellung abgeschlossen',
  'Tout est en ordre. Merci pour votre confiance.': 'Alles erledigt. Vielen Dank für Ihr Vertrauen.',
  'Votre commande a été annulée': 'Ihre Bestellung wurde storniert',
  'Si besoin, contactez le support.': 'Bei Fragen wenden Sie sich an unseren Kundenservice.',
  'Votre commande a été remboursée': 'Ihre Bestellung wurde erstattet',
  'Le remboursement a été effectué.': 'Die Erstattung wurde durchgeführt.',
  'En attente de paiement': 'Zahlung ausstehend',
  "Votre paiement n'a pas encore été confirmé. Vous pouvez réessayer le paiement ou nous contacter si besoin.": 'Ihre Zahlung wurde noch nicht bestätigt. Sie können die Zahlung erneut versuchen oder uns bei Bedarf kontaktieren.',
  // Bandeau de statut — clonage avec échange
  "Étape 1 : Nous préparons votre étiquette d'envoi": 'Schritt 1: Wir bereiten Ihr Versandetikett vor',
  'Vous recevrez par email une étiquette UPS pour nous envoyer votre ancienne pièce.': 'Sie erhalten per E-Mail ein UPS-Etikett, um uns Ihr Altteil zu senden.',
  'Étape 2 : Envoyez-nous votre ancienne pièce': 'Schritt 2: Senden Sie uns Ihr Altteil',
  'Votre étiquette UPS est prête. Imprimez-la et déposez votre colis en point relais UPS.': 'Ihr UPS-Etikett ist bereit. Drucken Sie es aus und geben Sie Ihr Paket in einem UPS Access Point ab.',
  'Étape 3 : Votre pièce est en route vers nos ateliers': 'Schritt 3: Ihr Teil ist auf dem Weg zu uns',
  'Nous vous notifierons dès réception.': 'Wir benachrichtigen Sie, sobald es bei uns eingetroffen ist.',
  'Étape 4 : Pièce reçue, clonage imminent': 'Schritt 4: Teil eingetroffen, das Klonen beginnt in Kürze',
  'Nos techniciens vont procéder à la lecture et au transfert des données.': 'Unsere Techniker lesen die Daten aus und übertragen sie.',
  'Étape 5 : Clonage en cours': 'Schritt 5: Klonen läuft',
  'Nos techniciens programment votre nouvelle pièce. Délai estimé : 2-5 jours ouvrés.': 'Unsere Techniker programmieren Ihr neues Teil. Voraussichtliche Dauer: 2–5 Werktage.',
  'Votre pièce clonée a été expédiée !': 'Ihr geklontes Teil wurde versendet!',
  'Suivez votre colis avec le numéro de suivi ci-dessous.': 'Verfolgen Sie Ihr Paket mit der Sendungsnummer unten.',
  'Étape 6 : Clonage terminé, expédition imminente': 'Schritt 6: Klonen abgeschlossen, Versand in Kürze',
  'Votre pièce programmée sera expédiée sous 24-48h.': 'Ihr programmiertes Teil wird innerhalb von 24–48 Std. versendet.',
  'Un problème a été détecté sur votre pièce': 'An Ihrem Teil wurde ein Problem festgestellt',
  'Notre équipe technique vous contactera dans les plus brefs délais pour trouver une solution.': 'Unser technisches Team meldet sich schnellstmöglich bei Ihnen, um eine Lösung zu finden.',
  // Bandeau de statut — service de clonage seul
  "Étape 1 : Nous préparons votre étiquette d'expédition aller": 'Schritt 1: Wir bereiten Ihr Etikett für den Hinversand vor',
  'Vous recevrez par email votre étiquette aller pré-payée pour nous envoyer vos 2 mécatroniques. Étiquettes aller et retour incluses dans le service.': 'Sie erhalten per E-Mail Ihr vorfrankiertes Etikett, um uns Ihre 2 Mechatroniken zu senden. Hin- und Rückversandetiketten sind im Service enthalten.',
  'Étape 2 : Envoyez-nous vos 2 mécatroniques': 'Schritt 2: Senden Sie uns Ihre 2 Mechatroniken',
  "Votre étiquette aller est prête. Emballez l'ancienne et la nouvelle ensemble, collez l'étiquette et expédiez-nous le colis.": 'Ihr Etikett für den Hinversand ist bereit. Verpacken Sie die alte und die neue Mechatronik zusammen, kleben Sie das Etikett auf und senden Sie uns das Paket.',
  'Étape 3 : Vos pièces sont en route vers notre atelier': 'Schritt 3: Ihre Teile sind auf dem Weg zu uns',
  'Étape 4 : Pièces reçues, clonage imminent': 'Schritt 4: Teile eingetroffen, das Klonen beginnt in Kürze',
  'Nos techniciens vont procéder au transfert logiciel TCU sous 24h ouvrées.': 'Unsere Techniker übertragen die TCU-Software innerhalb von 24 Stunden (Werktage).',
  'Transfert TCU en cours sur banc. Délai 24h ouvrées maximum.': 'Die TCU-Übertragung läuft auf dem Prüfstand. Dauer: höchstens 24 Stunden (Werktage).',
  'Vos 2 mécatroniques ont été réexpédiées !': 'Ihre 2 Mechatroniken wurden zurückgesendet!',
  'Étape 6 : Clonage terminé, retour imminent': 'Schritt 6: Klonen abgeschlossen, Rückversand in Kürze',
  'Vos 2 mécatroniques clonées vont être réexpédiées sous 24h.': 'Ihre 2 geklonten Mechatroniken werden innerhalb von 24 Std. zurückgesendet.',
  'Un problème a été détecté lors du clonage': 'Beim Klonen wurde ein Problem festgestellt',
  'Notre équipe technique vous contactera dans les plus brefs délais.': 'Unser technisches Team meldet sich schnellstmöglich bei Ihnen.',
  // Suivi de commande — statut, frise et historique
  "En cours d'acheminement": 'Unterwegs',
  'En livraison': 'In Zustellung',
  'Incident de livraison': 'Zustellproblem',
  'Suivi introuvable': 'Sendung nicht gefunden',
  'Validée': 'Bestätigt',
  'Préparation': 'Vorbereitung',
  'Étiquette envoyée': 'Etikett versendet',
  'Pièce en transit': 'Teil unterwegs',
  'Pièce reçue': 'Teil eingetroffen',
  'Clonage': 'Klonen',
  'Commande livrée': 'Bestellung zugestellt',
  'Commande expédiée': 'Bestellung versendet',
  'Paiement accepté': 'Zahlung bestätigt',
  'Commande en préparation': 'Bestellung in Bearbeitung',
  'Commande annulée': 'Bestellung storniert',
  'Commande remboursée': 'Bestellung erstattet',
  'Commande créée': 'Bestellung angelegt',
  'Livré': 'Zugestellt',
  'En cours de livraison': 'In Zustellung',
  'Tentative de livraison': 'Zustellversuch',
  'Pris en charge par le transporteur': 'Vom Versanddienstleister übernommen',
  'En transit': 'Unterwegs',
  'Informations d’expédition reçues': 'Versanddaten übermittelt',
  'Étiquette de récupération envoyée': 'Abholetikett versendet',
  'Votre pièce a été reçue par nos ateliers': 'Ihr Teil ist in unserer Werkstatt eingetroffen',
  'Clonage/programmation démarré': 'Klonen/Programmierung gestartet',
  'Problème détecté lors du clonage': 'Beim Klonen wurde ein Problem festgestellt',
  'Clonage terminé avec succès': 'Klonen erfolgreich abgeschlossen',
  'Pièce clonée expédiée': 'Geklontes Teil versendet',
  'Entre 08:00 et 18:00': 'Zwischen 08:00 und 18:00 Uhr',
  'Après expédition de votre commande': 'Nach dem Versand Ihrer Bestellung',
  'Le suivi transporteur est temporairement indisponible.': 'Die Sendungsverfolgung ist vorübergehend nicht verfügbar.',
  "Le suivi transporteur avancé n'est pas disponible en local.": 'Die erweiterte Sendungsverfolgung ist lokal nicht verfügbar.',
  "Le transporteur n'a pas encore fourni d'informations de suivi. Réessayez un peu plus tard.": 'Der Versanddienstleister hat noch keine Sendungsdaten übermittelt. Bitte versuchen Sie es später erneut.',
  'Impossible de récupérer le suivi transporteur.': 'Die Sendungsdaten konnten nicht abgerufen werden.',
  'Aucun numéro de suivi n’est renseigné pour cette commande.': 'Für diese Bestellung ist noch keine Sendungsnummer hinterlegt.',
};

/* Version anglaise (britannique) des mêmes textes : clé = texte français. */
const TEXTES_COMMANDE_EN = {
  "Paiement en attente": "Awaiting payment",
  "Payée": "Paid",
  "En préparation": "Being prepared",
  "Expédiée": "Dispatched",
  "Livrée": "Delivered",
  "Terminée": "Completed",
  "Annulée": "Cancelled",
  "Remboursée": "Refunded",
  "En attente": "Pending",
  "Retrait magasin": "Collection in store",
  "Livraison à domicile": "Home delivery",
  "Votre commande est en cours d'expédition": "Your order is on its way",
  "Livraison prévue sous 2-3 jours ouvrés.": "Delivery expected within 2-3 working days.",
  "Votre commande est validée": "Your order is confirmed",
  "Nous préparons votre colis.": "We're preparing your parcel.",
  "Votre commande a été livrée": "Your order has been delivered",
  "Merci pour votre commande.": "Thank you for your order.",
  "Commande terminée": "Order completed",
  "Tout est en ordre. Merci pour votre confiance.": "Everything is in order. Thank you for your trust.",
  "Votre commande a été annulée": "Your order has been cancelled",
  "Si besoin, contactez le support.": "If needed, please contact support.",
  "Votre commande a été remboursée": "Your order has been refunded",
  "Le remboursement a été effectué.": "The refund has been issued.",
  "En attente de paiement": "Awaiting payment",
  "Votre paiement n'a pas encore été confirmé. Vous pouvez réessayer le paiement ou nous contacter si besoin.": "Your payment has not been confirmed yet. You can retry the payment or contact us if needed.",
  "Étape 1 : Nous préparons votre étiquette d'envoi": "Step 1: We're preparing your shipping label",
  "Vous recevrez par email une étiquette UPS pour nous envoyer votre ancienne pièce.": "You'll receive a UPS label by email to send us your old part.",
  "Étape 2 : Envoyez-nous votre ancienne pièce": "Step 2: Send us your old part",
  "Votre étiquette UPS est prête. Imprimez-la et déposez votre colis en point relais UPS.": "Your UPS label is ready. Print it and drop your parcel at a UPS Access Point.",
  "Étape 3 : Votre pièce est en route vers nos ateliers": "Step 3: Your part is on its way to our workshop",
  "Nous vous notifierons dès réception.": "We'll let you know as soon as it arrives.",
  "Étape 4 : Pièce reçue, clonage imminent": "Step 4: Part received, cloning about to start",
  "Nos techniciens vont procéder à la lecture et au transfert des données.": "Our technicians will read and transfer the data.",
  "Étape 5 : Clonage en cours": "Step 5: Cloning in progress",
  "Nos techniciens programment votre nouvelle pièce. Délai estimé : 2-5 jours ouvrés.": "Our technicians are programming your new part. Estimated time: 2-5 working days.",
  "Votre pièce clonée a été expédiée !": "Your cloned part has been dispatched!",
  "Suivez votre colis avec le numéro de suivi ci-dessous.": "Track your parcel with the tracking number below.",
  "Étape 6 : Clonage terminé, expédition imminente": "Step 6: Cloning complete, dispatch imminent",
  "Votre pièce programmée sera expédiée sous 24-48h.": "Your programmed part will be dispatched within 24-48 hours.",
  "Un problème a été détecté sur votre pièce": "A problem has been found with your part",
  "Notre équipe technique vous contactera dans les plus brefs délais pour trouver une solution.": "Our technical team will contact you as soon as possible to find a solution.",
  "Étape 1 : Nous préparons votre étiquette d'expédition aller": "Step 1: We're preparing your outbound shipping label",
  "Vous recevrez par email votre étiquette aller pré-payée pour nous envoyer vos 2 mécatroniques. Étiquettes aller et retour incluses dans le service.": "You'll receive your prepaid outbound label by email to send us your 2 mechatronic units. Outbound and return labels are included in the service.",
  "Étape 2 : Envoyez-nous vos 2 mécatroniques": "Step 2: Send us your 2 mechatronic units",
  "Votre étiquette aller est prête. Emballez l'ancienne et la nouvelle ensemble, collez l'étiquette et expédiez-nous le colis.": "Your outbound label is ready. Pack the old and new units together, attach the label and send us the parcel.",
  "Étape 3 : Vos pièces sont en route vers notre atelier": "Step 3: Your parts are on their way to our workshop",
  "Étape 4 : Pièces reçues, clonage imminent": "Step 4: Parts received, cloning about to start",
  "Nos techniciens vont procéder au transfert logiciel TCU sous 24h ouvrées.": "Our technicians will carry out the TCU software transfer within 24 working hours.",
  "Transfert TCU en cours sur banc. Délai 24h ouvrées maximum.": "TCU transfer in progress on the test bench. 24 working hours maximum.",
  "Vos 2 mécatroniques ont été réexpédiées !": "Your 2 mechatronic units have been sent back!",
  "Étape 6 : Clonage terminé, retour imminent": "Step 6: Cloning complete, return imminent",
  "Vos 2 mécatroniques clonées vont être réexpédiées sous 24h.": "Your 2 cloned mechatronic units will be sent back within 24 hours.",
  "Un problème a été détecté lors du clonage": "A problem was found during cloning",
  "Notre équipe technique vous contactera dans les plus brefs délais.": "Our technical team will contact you as soon as possible.",
  "En cours d'acheminement": "In transit",
  "En livraison": "Out for delivery",
  "Incident de livraison": "Delivery issue",
  "Suivi introuvable": "Tracking not found",
  "Validée": "Confirmed",
  "Préparation": "Preparation",
  "Étiquette envoyée": "Label sent",
  "Pièce en transit": "Part in transit",
  "Pièce reçue": "Part received",
  "Clonage": "Cloning",
  "Commande livrée": "Order delivered",
  "Commande expédiée": "Order dispatched",
  "Paiement accepté": "Payment accepted",
  "Commande en préparation": "Order being prepared",
  "Commande annulée": "Order cancelled",
  "Commande remboursée": "Order refunded",
  "Commande créée": "Order created",
  "Livré": "Delivered",
  "En cours de livraison": "Out for delivery",
  "Tentative de livraison": "Delivery attempted",
  "Pris en charge par le transporteur": "Collected by the carrier",
  "En transit": "In transit",
  "Informations d’expédition reçues": "Shipping information received",
  "Étiquette de récupération envoyée": "Collection label sent",
  "Votre pièce a été reçue par nos ateliers": "Your part has been received by our workshop",
  "Clonage/programmation démarré": "Cloning/programming started",
  "Problème détecté lors du clonage": "Problem found during cloning",
  "Clonage terminé avec succès": "Cloning completed successfully",
  "Pièce clonée expédiée": "Cloned part dispatched",
  "Entre 08:00 et 18:00": "Between 08:00 and 18:00",
  "Après expédition de votre commande": "After your order is dispatched",
  "Le suivi transporteur est temporairement indisponible.": "Carrier tracking is temporarily unavailable.",
  "Le suivi transporteur avancé n'est pas disponible en local.": "Advanced carrier tracking is not available locally.",
  "Le transporteur n'a pas encore fourni d'informations de suivi. Réessayez un peu plus tard.": "The carrier hasn't provided tracking information yet. Please try again a little later.",
  "Impossible de récupérer le suivi transporteur.": "Unable to retrieve carrier tracking.",
  "Aucun numéro de suivi n’est renseigné pour cette commande.": "No tracking number has been entered for this order yet.",
};

function texteCommande(lang, texteFr) {
  const table = lang === 'de' ? TEXTES_COMMANDE_DE : (lang === 'en' ? TEXTES_COMMANDE_EN : null);
  if (!table || typeof texteFr !== 'string') return texteFr;
  return Object.prototype.hasOwnProperty.call(table, texteFr) ? table[texteFr] : texteFr;
}

function formatShippingMethod(value) {
  switch (value) {
    case 'retrait':
      return 'Retrait magasin';
    case 'domicile':
    default:
      return 'Livraison à domicile';
  }
}

// Sous-titre du bandeau « expédiée » des commandes standard (voir getOrderDetailPage).
const SOUS_TITRE_EXPEDIEE = 'Livraison prévue sous 2-3 jours ouvrés.';

function getOrderStatusBanner(order) {
  const status = order && typeof order === 'object' && order.status ? order.status : (typeof order === 'string' ? order : 'pending_payment');
  const orderType = order && typeof order === 'object' ? (order.orderType || 'standard') : 'standard';
  const cloningStatus = order && typeof order === 'object' ? (order.cloningStatus || null) : null;

  // ─── Commandes CLONAGE : messages adaptés au parcours inversé ───
  if (orderType === 'exchange_cloning' && cloningStatus) {
    switch (cloningStatus) {
      case 'pending_label':
        return { title: 'Étape 1 : Nous préparons votre étiquette d\'envoi', subtitle: 'Vous recevrez par email une étiquette UPS pour nous envoyer votre ancienne pièce.', icon: 'mail', bgClass: 'bg-amber-500' };
      case 'label_sent':
        return { title: 'Étape 2 : Envoyez-nous votre ancienne pièce', subtitle: 'Votre étiquette UPS est prête. Imprimez-la et déposez votre colis en point relais UPS.', icon: 'package_2', bgClass: 'bg-orange-500' };
      case 'client_piece_in_transit':
        return { title: 'Étape 3 : Votre pièce est en route vers nos ateliers', subtitle: 'Nous vous notifierons dès réception.', icon: 'local_shipping', bgClass: 'bg-blue-500' };
      case 'client_piece_received':
        return { title: 'Étape 4 : Pièce reçue, clonage imminent', subtitle: 'Nos techniciens vont procéder à la lecture et au transfert des données.', icon: 'precision_manufacturing', bgClass: 'bg-indigo-500' };
      case 'cloning_in_progress':
        return { title: 'Étape 5 : Clonage en cours', subtitle: 'Nos techniciens programment votre nouvelle pièce. Délai estimé : 2-5 jours ouvrés.', icon: 'memory', bgClass: 'bg-violet-600' };
      case 'cloning_done':
        if (status === 'shipped') {
          return { title: 'Votre pièce clonée a été expédiée !', subtitle: 'Suivez votre colis avec le numéro de suivi ci-dessous.', icon: 'local_shipping', bgClass: 'bg-green-600' };
        }
        return { title: 'Étape 6 : Clonage terminé, expédition imminente', subtitle: 'Votre pièce programmée sera expédiée sous 24-48h.', icon: 'check_circle', bgClass: 'bg-green-600' };
      case 'cloning_failed':
        return { title: 'Un problème a été détecté sur votre pièce', subtitle: 'Notre équipe technique vous contactera dans les plus brefs délais pour trouver une solution.', icon: 'warning', bgClass: 'bg-red-600' };
    }
  }

  // ─── Commandes CLONAGE STANDALONE (service 199€) : 2 pièces aller-retour ───
  if (orderType === 'standalone_cloning' && cloningStatus) {
    switch (cloningStatus) {
      case 'pending_label':
        return { title: 'Étape 1 : Nous préparons votre étiquette d\'expédition aller', subtitle: 'Vous recevrez par email votre étiquette aller pré-payée pour nous envoyer vos 2 mécatroniques. Étiquettes aller et retour incluses dans le service.', icon: 'mail', bgClass: 'bg-amber-500' };
      case 'label_sent':
        return { title: 'Étape 2 : Envoyez-nous vos 2 mécatroniques', subtitle: 'Votre étiquette aller est prête. Emballez l\'ancienne et la nouvelle ensemble, collez l\'étiquette et expédiez-nous le colis.', icon: 'package_2', bgClass: 'bg-orange-500' };
      case 'client_piece_in_transit':
        return { title: 'Étape 3 : Vos pièces sont en route vers notre atelier', subtitle: 'Nous vous notifierons dès réception.', icon: 'local_shipping', bgClass: 'bg-blue-500' };
      case 'client_piece_received':
        return { title: 'Étape 4 : Pièces reçues, clonage imminent', subtitle: 'Nos techniciens vont procéder au transfert logiciel TCU sous 24h ouvrées.', icon: 'precision_manufacturing', bgClass: 'bg-indigo-500' };
      case 'cloning_in_progress':
        return { title: 'Étape 5 : Clonage en cours', subtitle: 'Transfert TCU en cours sur banc. Délai 24h ouvrées maximum.', icon: 'memory', bgClass: 'bg-violet-600' };
      case 'cloning_done':
        if (status === 'shipped') {
          return { title: 'Vos 2 mécatroniques ont été réexpédiées !', subtitle: 'Suivez votre colis avec le numéro de suivi ci-dessous.', icon: 'local_shipping', bgClass: 'bg-green-600' };
        }
        return { title: 'Étape 6 : Clonage terminé, retour imminent', subtitle: 'Vos 2 mécatroniques clonées vont être réexpédiées sous 24h.', icon: 'check_circle', bgClass: 'bg-green-600' };
      case 'cloning_failed':
        return { title: 'Un problème a été détecté lors du clonage', subtitle: 'Notre équipe technique vous contactera dans les plus brefs délais.', icon: 'warning', bgClass: 'bg-red-600' };
    }
  }

  // ─── Commandes standard / échange : messages existants ───
  switch (status) {
    case 'shipped':
      return { title: "Votre commande est en cours d'expédition", subtitle: SOUS_TITRE_EXPEDIEE, icon: 'local_shipping', bgClass: 'bg-blue-600' };
    case 'label_created':
    case 'paid':
    case 'processing':
      return { title: 'Votre commande est validée', subtitle: 'Nous préparons votre colis.', icon: 'inventory_2', bgClass: 'bg-blue-600' };
    case 'delivered':
      return { title: 'Votre commande a été livrée', subtitle: 'Merci pour votre commande.', icon: 'task_alt', bgClass: 'bg-green-600' };
    case 'completed':
      return { title: 'Commande terminée', subtitle: 'Tout est en ordre. Merci pour votre confiance.', icon: 'task_alt', bgClass: 'bg-slate-600' };
    case 'cancelled':
      return { title: 'Votre commande a été annulée', subtitle: 'Si besoin, contactez le support.', icon: 'cancel', bgClass: 'bg-red-600' };
    case 'refunded':
      return { title: 'Votre commande a été remboursée', subtitle: 'Le remboursement a été effectué.', icon: 'currency_exchange', bgClass: 'bg-slate-600' };
    case 'pending_payment':
    default:
      return { title: 'En attente de paiement', subtitle: 'Votre paiement n\'a pas encore été confirmé. Vous pouvez réessayer le paiement ou nous contacter si besoin.', icon: 'hourglass_top', bgClass: 'bg-amber-500' };
  }
}

function formatOrderStatus(status) {
  switch (status) {
    case 'pending_payment':
      return 'Paiement en attente';
    case 'paid':
      return 'Payée';
    case 'label_created':
    case 'processing':
      return 'En préparation';
    case 'shipped':
      return 'Expédiée';
    case 'delivered':
      return 'Livrée';
    case 'completed':
      return 'Terminée';
    case 'cancelled':
      return 'Annulée';
    case 'refunded':
      return 'Remboursée';
    default:
      return '—';
  }
}

async function getAccount(req, res, next) {
  try {
    /* Page d'arrivée après « Anmelden » et lien « Übersicht » des pages commande
       allemandes : elle restait en français entre deux pages allemandes. */
    const lang = applyCheckoutLocale(req, res);
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;

    let addresses = [];
    let defaultAddress = null;

    let inProgressOrderCount = 0;
    let recentOrders = [];

    if (dbConnected && sessionUser && sessionUser._id) {
      const user = await User.findById(sessionUser._id).lean();

      if (!user) {
        delete req.session.user;
        return res.redirect('/compte/connexion?returnTo=%2Fcompte');
      }

      addresses = Array.isArray(user.addresses) ? user.addresses : [];
      defaultAddress = addresses.find((a) => a && a.isDefault) || null;

      req.session.user = {
        _id: String(user._id),
        accountType: user.accountType,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        companyName: user.companyName || '',
        discountPercent: typeof user.discountPercent === 'number' ? user.discountPercent : 0,
      };

      req.session.accountType = user.accountType;

      const inProgressStatuses = ['pending_payment', 'paid', 'processing', 'label_created', 'shipped'];
      inProgressOrderCount = await Order.countDocuments({
        userId: user._id,
        status: { $in: inProgressStatuses },
      });

      const orders = await Order.find({ userId: user._id })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean();

      recentOrders = orders.map((o) => ({
        id: String(o._id),
        number: o.number,
        date: lang === 'de' ? formatDateDE(o.createdAt) : (lang === 'en' ? formatDateEN(o.createdAt) : formatDateFR(o.createdAt)),
        status: texteCommande(lang, formatOrderStatus(o.status)),
        total: formatEuro(getOrderTotalCents(o)),
      }));
    }

    // SAV : compteur ouverts + nouvelles réponses
    let savOpen = 0; let savUnread = 0;
    try {
      const SavTicket = require('../models/SavTicket');
      const email = (req.session.user.email || '').toLowerCase();
      const SAV_OPEN = ['ouvert','pre_qualification','en_attente_documents','retour_demande','en_transit_retour','recu_atelier','en_analyse','en_attente_decision_client'];
      [savOpen, savUnread] = await Promise.all([
        SavTicket.countDocuments({ 'client.email': email, statut: { $in: SAV_OPEN } }),
        SavTicket.countDocuments({
          'client.email': email,
          $expr: { $and: [ { $ne: ['$lastAdminMessageAt', null] }, { $or: [ { $eq: ['$lastClientReadAt', null] }, { $gt: ['$lastAdminMessageAt', '$lastClientReadAt'] } ] } ] },
        }),
      ]);
    } catch (_) {}

    return res.render('account/index', {
      title: `${traduire(lang, 'account.dashboardTitle')} - ${brand.NAME}`,
      dbConnected,
      currentUser: req.session.user || null,
      accountType: req.session.accountType === 'pro' ? 'pro' : 'particulier',
      addressCount: addresses.length,
      defaultAddress,
      orderCount: inProgressOrderCount,
      vehicleCount: 0,
      orders: recentOrders,
      vehicles: [],
      savOpen,
      savUnread,
    });
  } catch (err) {
    return next(err);
  }
}

async function getOrdersPage(req, res, next) {
  try {
    // Lien « Bestellung verfolgen » des pages /de : même langue que le tunnel.
    const lang = applyCheckoutLocale(req, res);
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('account/orders', {
        title: `${traduire(lang, 'account.ordersTitle')} - ${brand.NAME}`,
        dbConnected,
        orders: [],
      });
    }

    const orders = await Order.find({ userId: sessionUser._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const viewOrders = orders.map((o) => {
      const dateParts = formatOrderListDate(o.createdAt, require('../config/langues').localeIntl(lang));
      const badge = getStatusBadge(o.status);
      const statusBadge = { ...badge, label: texteCommande(lang, badge.label) };
      const itemCount = Array.isArray(o.items)
        ? o.items.reduce((sum, it) => {
            if (!it || !Number.isFinite(it.quantity)) return sum;
            return sum + it.quantity;
          }, 0)
        : 0;
      const consigne = computeConsigneSummaryForOrder(o, lang);

      const isPaid = getTrimmedString(o && o.paymentStatus).toLowerCase() === 'paid';
      const invoiceUrl = isPaid ? `/compte/commandes/${encodeURIComponent(String(o._id))}/facture.pdf` : '';

      return {
        id: String(o._id),
        number: o.number,
        date: formatDateFR(o.createdAt),
        dateLine1: dateParts.line1,
        dateLine2: dateParts.line2,
        itemCount,
        status: texteCommande(lang, formatOrderStatus(o.status)),
        statusKey: o.status,
        statusBadge,
        total: formatEuro(getOrderTotalCents(o)),
        consigne,
        invoiceUrl,
      };
    });

    return res.render('account/orders', {
      title: `${traduire(lang, 'account.ordersTitle')} - ${brand.NAME}`,
      dbConnected,
      orders: viewOrders,
    });
  } catch (err) {
    return next(err);
  }
}

function getGaragePage(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;

  return res.render('account/garage', {
    title: `Mon garage - ${brand.NAME}`,
    dbConnected,
    vehicles: [],
  });
}

function setAccountType(req, res) {
  if (req.session.user) {
    const returnToBlocked = getSafeReturnTo(req.body.returnTo);
    return res.redirect(returnToBlocked || '/compte');
  }

  const type = typeof req.body.type === 'string' ? req.body.type : '';
  req.session.accountType = type === 'pro' ? 'pro' : 'particulier';

  const returnTo = getSafeReturnTo(req.body.returnTo);
  const target = returnTo || '/compte';

  if (!req.session || typeof req.session.save !== 'function') {
    return res.redirect(target);
  }

  return req.session.save(() => res.redirect(target));
}

function getLogin(req, res) {
  // Ouverte depuis le panier : même langue que le tunnel (allemand si la visite venait de /de).
  const lang = applyCheckoutLocale(req, res);
  const dbConnected = mongoose.connection.readyState === 1;
  const returnTo = getSafeReturnTo(req.query.returnTo) || '/compte';

  const successMessage = req.session && req.session.accountSuccess ? String(req.session.accountSuccess) : null;
  if (req.session) delete req.session.accountSuccess;

  res.render('account/login', {
    title: `${traduire(lang, 'account.loginTitle')} - ${brand.NAME}`,
    dbConnected,
    errorMessage: null,
    successMessage,
    email: '',
    returnTo,
  });
}

async function postLogin(req, res, next) {
  try {
    const lang = applyCheckoutLocale(req, res);
    const dbConnected = mongoose.connection.readyState === 1;

    const ip = getClientIp(req);
    const honeypot = getTrimmedString(req.body && req.body.website);
    if (honeypot) {
      return res.status(401).render('account/login', {
        title: `${traduire(lang, 'account.loginTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errInvalidCredentials'),
        email: normalizeEmail(req.body.email),
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    const limit = consumeRateLimit(LOGIN_BUCKETS, ip, { limit: 25, windowMs: 10 * 60 * 1000 });
    if (limit.limited) {
      return res.status(429).render('account/login', {
        title: `${traduire(lang, 'account.loginTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errTooManyAttempts'),
        email: normalizeEmail(req.body.email),
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    if (!dbConnected) {
      return res.status(503).render('account/login', {
        title: `${traduire(lang, 'account.loginTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errLoginDbUnavailable'),
        email: normalizeEmail(req.body.email),
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    const email = normalizeEmail(req.body.email);
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(400).render('account/login', {
        title: `${traduire(lang, 'account.loginTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errEmailPasswordRequired'),
        email,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    const user = await User.findOne({ email }).lean();

    if (!user) {
      return res.status(401).render('account/login', {
        title: `${traduire(lang, 'account.loginTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errInvalidCredentials'),
        email,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    const computed = hashPassword(password, user.passwordSalt);

    if (computed !== user.passwordHash) {
      return res.status(401).render('account/login', {
        title: `${traduire(lang, 'account.loginTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errInvalidCredentials'),
        email,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    const nextSessionUser = {
      _id: String(user._id),
      accountType: user.accountType,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      companyName: user.companyName || '',
      discountPercent: typeof user.discountPercent === 'number' ? user.discountPercent : 0,
    };

    /* Visitor timeline : login + remember email hash for cross-device stitch */
    rememberEmail(req, user.email);
    trackEvent(req, 'login', { meta: { method: 'email' } });

    const returnTo = getSafeReturnTo(req.body.returnTo);
    const target = returnTo || '/compte';

    const prevCart = req.session && req.session.cart ? req.session.cart : null;
    const prevCheckout = req.session && req.session.checkout ? req.session.checkout : null;
    const prevPromoCode = req.session && req.session.promoCode ? req.session.promoCode : null;
    /* La langue du tunnel survit à la connexion : sans elle, un client allemand
       repassait en français juste après « Anmelden » (paiement Mollie, e-mails
       et Order.lang compris). Recopiée seulement si elle existait. */
    const prevLang = req.session && req.session.preferredLang ? req.session.preferredLang : null;

    if (req.session && typeof req.session.regenerate === 'function') {
      return req.session.regenerate((err) => {
        if (err) return next(err);
        if (prevCart) req.session.cart = prevCart;
        if (prevCheckout) req.session.checkout = prevCheckout;
        if (prevPromoCode) req.session.promoCode = prevPromoCode;
        if (prevLang) req.session.preferredLang = prevLang;
        req.session.user = nextSessionUser;
        req.session.accountType = user.accountType;
        /* Rattrape les ajouts panier faits en anonyme */
        logExistingCartItems(req);
        return req.session.save(() => res.redirect(target));
      });
    }

    req.session.user = nextSessionUser;
    req.session.accountType = user.accountType;
    /* Rattrape les ajouts panier faits en anonyme */
    logExistingCartItems(req);
    return req.session.save(() => res.redirect(target));
  } catch (err) {
    return next(err);
  }
}

function getSecurity(req, res) {
  const dbConnected = mongoose.connection.readyState === 1;

  res.render('account/security', {
    title: `Sécurité - ${brand.NAME}`,
    dbConnected,
    errorMessage: null,
    successMessage: null,
  });
}

async function postSecurity(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('account/security', {
        title: `Sécurité - ${brand.NAME}`,
        dbConnected,
        errorMessage: "La base de données n'est pas disponible. Impossible de changer le mot de passe.",
        successMessage: null,
      });
    }

    const currentPassword = typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
    const confirmPassword = typeof req.body.confirmPassword === 'string' ? req.body.confirmPassword : '';

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).render('account/security', {
        title: `Sécurité - ${brand.NAME}`,
        dbConnected,
        errorMessage: 'Merci de remplir tous les champs.',
        successMessage: null,
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).render('account/security', {
        title: `Sécurité - ${brand.NAME}`,
        dbConnected,
        errorMessage: 'Le nouveau mot de passe doit faire au moins 6 caractères.',
        successMessage: null,
      });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).render('account/security', {
        title: `Sécurité - ${brand.NAME}`,
        dbConnected,
        errorMessage: 'La confirmation du mot de passe ne correspond pas.',
        successMessage: null,
      });
    }

    const user = await User.findById(sessionUser._id);

    if (!user) {
      delete req.session.user;
      return res.redirect('/compte');
    }

    const computedCurrent = hashPassword(currentPassword, user.passwordSalt);

    if (computedCurrent !== user.passwordHash) {
      return res.status(401).render('account/security', {
        title: `Sécurité - ${brand.NAME}`,
        dbConnected,
        errorMessage: 'Votre mot de passe actuel est incorrect.',
        successMessage: null,
      });
    }

    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = hashPassword(newPassword, newSalt);

    user.passwordSalt = newSalt;
    user.passwordHash = newHash;
    await user.save();

    return res.render('account/security', {
      title: `Sécurité - ${brand.NAME}`,
      dbConnected,
      errorMessage: null,
      successMessage: 'Mot de passe mis à jour avec succès.',
    });
  } catch (err) {
    return next(err);
  }
}

async function getAddresses(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    /* Page restée en français, mais ouverte depuis le tunnel allemand (« Gérer
       mes adresses ») : le pays proposé suit la session, comme au paiement. Avec
       « France », une adresse à Berlin saisie sans toucher au pays partait au
       tarif France. */
    const paysParDefaut = ({ de: 'Allemagne', en: 'Royaume-Uni' })[req.session && req.session.preferredLang] || 'France';
    const sessionUser = req.session.user;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('account/addresses', {
        title: `Mes adresses - ${brand.NAME}`,
        dbConnected,
        errorMessage: "La base de données n'est pas disponible. Impossible d'afficher vos adresses.",
        addresses: [],
        form: {
          label: '',
          fullName: '',
          phone: '',
          line1: '',
          line2: '',
          postalCode: '',
          city: '',
          country: paysParDefaut,
          isDefault: false,
        },
      });
    }

    const user = await User.findById(sessionUser._id).lean();

    if (!user) {
      delete req.session.user;
      return res.redirect('/compte');
    }

    const addresses = Array.isArray(user.addresses) ? user.addresses : [];

    return res.render('account/addresses', {
      title: `Mes adresses - ${brand.NAME}`,
      dbConnected,
      errorMessage: null,
      addresses,
      form: {
        label: '',
        fullName: '',
        phone: '',
        line1: '',
        line2: '',
        postalCode: '',
        city: '',
        country: paysParDefaut,
        isDefault: addresses.length === 0,
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function postAddAddress(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    const label = typeof req.body.label === 'string' ? req.body.label.trim() : '';
    const fullName = typeof req.body.fullName === 'string' ? req.body.fullName.trim() : '';
    const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
    const line1 = typeof req.body.line1 === 'string' ? req.body.line1.trim() : '';
    const line2 = typeof req.body.line2 === 'string' ? req.body.line2.trim() : '';
    const postalCode = typeof req.body.postalCode === 'string' ? req.body.postalCode.trim() : '';
    const city = typeof req.body.city === 'string' ? req.body.city.trim() : '';
    const country = typeof req.body.country === 'string' ? req.body.country.trim() : 'France';
    const isDefault = req.body.isDefault === 'on' || req.body.isDefault === 'true' || req.body.isDefault === true;

    const form = {
      label,
      fullName,
      phone,
      line1,
      line2,
      postalCode,
      city,
      country: country || 'France',
      isDefault: !!isDefault,
    };

    if (!dbConnected) {
      return res.status(503).render('account/addresses', {
        title: `Mes adresses - ${brand.NAME}`,
        dbConnected,
        errorMessage: "La base de données n'est pas disponible. Impossible d'ajouter une adresse.",
        addresses: [],
        form,
      });
    }

    if (!line1 || !postalCode || !city) {
      const userLean = await User.findById(sessionUser._id).lean();
      const addresses = userLean && Array.isArray(userLean.addresses) ? userLean.addresses : [];

      return res.status(400).render('account/addresses', {
        title: `Mes adresses - ${brand.NAME}`,
        dbConnected,
        errorMessage: 'Merci de renseigner au minimum : adresse, code postal et ville.',
        addresses,
        form,
      });
    }

    const user = await User.findById(sessionUser._id);

    if (!user) {
      delete req.session.user;
      return res.redirect('/compte');
    }

    if (!Array.isArray(user.addresses)) {
      user.addresses = [];
    }

    const shouldBeDefault = user.addresses.length === 0 || isDefault;

    if (shouldBeDefault) {
      user.addresses.forEach((a) => {
        a.isDefault = false;
      });
    }

    user.addresses.push({
      label,
      fullName,
      phone,
      line1,
      line2,
      postalCode,
      city,
      country: country || 'France',
      isDefault: shouldBeDefault,
    });

    await user.save();
    return res.redirect('/compte/adresses');
  } catch (err) {
    return next(err);
  }
}

async function postSetDefaultAddress(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;
    const addressId = typeof req.params.addressId === 'string' ? req.params.addressId : '';

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.redirect('/compte/adresses');
    }

    const user = await User.findById(sessionUser._id);
    if (!user) {
      delete req.session.user;
      return res.redirect('/compte');
    }

    if (!Array.isArray(user.addresses) || user.addresses.length === 0) {
      return res.redirect('/compte/adresses');
    }

    const target = user.addresses.id(addressId);
    if (!target) {
      return res.redirect('/compte/adresses');
    }

    user.addresses.forEach((a) => {
      a.isDefault = false;
    });
    target.isDefault = true;

    await user.save();
    return res.redirect('/compte/adresses');
  } catch (err) {
    return next(err);
  }
}

async function postDeleteAddress(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;
    const addressId = typeof req.params.addressId === 'string' ? req.params.addressId : '';

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.redirect('/compte/adresses');
    }

    const user = await User.findById(sessionUser._id);
    if (!user) {
      delete req.session.user;
      return res.redirect('/compte');
    }

    if (!Array.isArray(user.addresses) || user.addresses.length === 0) {
      return res.redirect('/compte/adresses');
    }

    const target = user.addresses.id(addressId);
    if (!target) {
      return res.redirect('/compte/adresses');
    }

    const wasDefault = !!target.isDefault;
    target.deleteOne();

    if (wasDefault && user.addresses.length > 0) {
      user.addresses[0].isDefault = true;
    }

    await user.save();
    return res.redirect('/compte/adresses');
  } catch (err) {
    return next(err);
  }
}

function getRegister(req, res) {
  // Lien « Konto erstellen » de la connexion allemande : même langue que le tunnel.
  const lang = applyCheckoutLocale(req, res);
  const dbConnected = mongoose.connection.readyState === 1;
  const returnTo = getSafeReturnTo(req.query.returnTo) || '/compte';

  /* ?type=pro : lien « Ouvrez un compte pro » du panier et des fiches. */
  const defaultType = (req.session.accountType === 'pro' || req.query.type === 'pro') ? 'pro' : 'particulier';

  res.render('account/register', {
    title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
    dbConnected,
    errorMessage: null,
    form: {
      accountType: defaultType,
      firstName: '',
      lastName: '',
      email: '',
      companyName: '',
      siret: '',
    },
    returnTo,
  });
}

async function postRegister(req, res, next) {
  try {
    const lang = applyCheckoutLocale(req, res);
    const dbConnected = mongoose.connection.readyState === 1;

    const ip = getClientIp(req);
    const honeypot = getTrimmedString(req.body && req.body.website);
    if (honeypot) {
      return res.status(400).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errRequiredFields'),
        form: {
          accountType: req.body.accountType === 'pro' ? 'pro' : 'particulier',
          firstName: typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '',
          lastName: typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '',
          email: normalizeEmail(req.body.email),
          companyName: typeof req.body.companyName === 'string' ? req.body.companyName.trim() : '',
          siret: typeof req.body.siret === 'string' ? req.body.siret.trim() : '',
        },
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    const limit = consumeRateLimit(REGISTER_BUCKETS, ip, { limit: 12, windowMs: 10 * 60 * 1000 });
    if (limit.limited) {
      return res.status(429).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errTooManyAttempts'),
        form: {
          accountType: req.body.accountType === 'pro' ? 'pro' : 'particulier',
          firstName: typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '',
          lastName: typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '',
          email: normalizeEmail(req.body.email),
          companyName: typeof req.body.companyName === 'string' ? req.body.companyName.trim() : '',
          siret: typeof req.body.siret === 'string' ? req.body.siret.trim() : '',
        },
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }
    const accountType = req.body.accountType === 'pro' ? 'pro' : 'particulier';
    const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';
    const email = normalizeEmail(req.body.email);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const companyName = typeof req.body.companyName === 'string' ? req.body.companyName.trim() : '';
    const siret = typeof req.body.siret === 'string' ? req.body.siret.trim() : '';
    const acceptTerms = req.body.acceptTerms === 'on' || req.body.acceptTerms === 'true' || req.body.acceptTerms === true;

    const form = {
      accountType,
      firstName,
      lastName,
      email,
      companyName,
      siret,
    };

    if (!dbConnected) {
      return res.status(503).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errRegisterDbUnavailable'),
        form,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    if (!firstName || !lastName || !email || !password) {
      return res.status(400).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errRequiredFields'),
        form,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    if (!acceptTerms) {
      return res.status(400).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errAcceptTerms'),
        form,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    if (password.length < 6) {
      return res.status(400).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errPasswordTooShort'),
        form,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    if (accountType === 'pro' && (!companyName || !siret)) {
      return res.status(400).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errProCompanyRequired'),
        form,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt);

    /* Le formulaire allemand propose « Firmennummer (SIRET oder USt-IdNr.) »,
       exemple DE123456789 ; le formulaire français demande un SIRET. Un n° de
       TVA intracommunautaire reconnu est recopié dans `vatNumberEu` — c'est le
       champ que lit l'autoliquidation.
       Le test porte sur le format RÉEL du pays (viesValidator) : « 2 lettres +
       2 à 12 caractères » prenait aussi les numéros de registre du commerce
       allemands (« HRB 123456 » → préfixe HR, Croatie).
       `siret` garde la saisie DANS TOUS LES CAS : la vider faisait disparaître
       le numéro d'entreprise des factures (invoicePdf ne lit que `siret`) et
       bloquait /compte/profil, qui l'exige pour un compte pro. C'est la facture
       qui choisit l'intitulé — « N° TVA » plutôt que « SIRET » — pas le
       stockage. */
    const numeroEntreprise = accountType === 'pro' ? siret.replace(/[\s.\-]/g, '').toUpperCase() : '';
    const estNumeroTvaUe = estFormatTvaUe(numeroEntreprise);

    const created = await User.create({
      accountType,
      /* Langue des e-mails liés au compte (bienvenue, mot de passe oublié) :
         celle du parcours d'inscription, comme le compte créé en invité au
         paiement. Sans elle, le compte valait « fr » par défaut. */
      lang: (lang === 'de' || lang === 'en') ? lang : 'fr',
      firstName,
      lastName,
      email,
      passwordSalt: salt,
      passwordHash,
      companyName: accountType === 'pro' ? companyName : '',
      siret: accountType === 'pro' ? siret : '',
      vatNumberEu: estNumeroTvaUe ? numeroEntreprise : '',
    });

    try {
      await emailService.sendWelcomeEmail({ user: created });
    } catch (err) {
      console.error('Erreur email bienvenue :', err && err.message ? err.message : err);
    }

    const nextSessionUser = {
      _id: String(created._id),
      accountType: created.accountType,
      firstName: created.firstName,
      lastName: created.lastName,
      email: created.email,
      companyName: created.companyName || '',
      discountPercent: typeof created.discountPercent === 'number' ? created.discountPercent : 0,
    };

    /* Visitor timeline : création de compte + email hash */
    rememberEmail(req, created.email);
    trackEvent(req, 'account_create', { meta: { accountType: created.accountType } });

    const returnTo = getSafeReturnTo(req.body.returnTo);
    const target = returnTo || '/compte';

    const prevCart = req.session && req.session.cart ? req.session.cart : null;
    const prevCheckout = req.session && req.session.checkout ? req.session.checkout : null;
    const prevPromoCode = req.session && req.session.promoCode ? req.session.promoCode : null;
    /* La langue du tunnel survit à la connexion : sans elle, un client allemand
       repassait en français juste après « Anmelden » (paiement Mollie, e-mails
       et Order.lang compris). Recopiée seulement si elle existait. */
    const prevLang = req.session && req.session.preferredLang ? req.session.preferredLang : null;

    if (req.session && typeof req.session.regenerate === 'function') {
      return req.session.regenerate((err) => {
        if (err) return next(err);
        if (prevCart) req.session.cart = prevCart;
        if (prevCheckout) req.session.checkout = prevCheckout;
        if (prevPromoCode) req.session.promoCode = prevPromoCode;
        if (prevLang) req.session.preferredLang = prevLang;
        req.session.user = nextSessionUser;
        req.session.accountType = created.accountType;
        /* Rattrape les ajouts panier faits en anonyme */
        logExistingCartItems(req);
        return req.session.save(() => res.redirect(target));
      });
    }

    req.session.user = nextSessionUser;
    req.session.accountType = created.accountType;
    /* Rattrape les ajouts panier faits en anonyme */
    logExistingCartItems(req);
    return req.session.save(() => res.redirect(target));
  } catch (err) {
    if (err && err.code === 11000) {
      const lang = applyCheckoutLocale(req, res);
      const dbConnected = mongoose.connection.readyState === 1;
      const form = {
        accountType: req.body.accountType === 'pro' ? 'pro' : 'particulier',
        firstName: typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '',
        lastName: typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '',
        email: normalizeEmail(req.body.email),
        companyName: typeof req.body.companyName === 'string' ? req.body.companyName.trim() : '',
        siret: typeof req.body.siret === 'string' ? req.body.siret.trim() : '',
      };

      return res.status(409).render('account/register', {
        title: `${traduire(lang, 'account.registerTitle')} - ${brand.NAME}`,
        dbConnected,
        errorMessage: traduire(lang, 'account.errEmailExists'),
        form,
        returnTo: getSafeReturnTo(req.body.returnTo) || '/compte',
      });
    }

    return next(err);
  }
}

function postLogout(req, res) {
  delete req.session.user;

  const returnTo = getSafeReturnTo(req.body.returnTo);
  const target = returnTo || '/';

  if (!req.session || typeof req.session.save !== 'function') {
    return res.redirect(target);
  }

  return req.session.save(() => res.redirect(target));
}

async function getProfile(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    if (!dbConnected) {
      return res.status(503).render('account/profile', {
        title: `Mon profil - ${brand.NAME}`,
        dbConnected,
        errorMessage: "La base de données n'est pas disponible. Impossible d'afficher le profil.",
        form: {
          accountType: sessionUser.accountType === 'pro' ? 'pro' : 'particulier',
          firstName: sessionUser.firstName || '',
          lastName: sessionUser.lastName || '',
          email: sessionUser.email || '',
          companyName: '',
          siret: '',
        },
      });
    }

    const user = await User.findById(sessionUser._id).lean();

    if (!user) {
      delete req.session.user;
      return res.redirect('/compte');
    }

    return res.render('account/profile', {
      title: `Mon profil - ${brand.NAME}`,
      dbConnected,
      errorMessage: null,
      form: {
        accountType: user.accountType === 'pro' ? 'pro' : 'particulier',
        firstName: user.firstName || '',
        lastName: user.lastName || '',
        email: user.email || '',
        companyName: user.companyName || '',
        siret: user.siret || '',
        smsOptIn: Boolean(user.smsOptIn),
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function postProfile(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const sessionUser = req.session.user;

    if (!sessionUser || !sessionUser._id) {
      return res.redirect('/compte');
    }

    const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';
    const companyName = typeof req.body.companyName === 'string' ? req.body.companyName.trim() : '';
    const siret = typeof req.body.siret === 'string' ? req.body.siret.trim() : '';
    const smsOptIn = req.body.smsOptIn === 'true' || req.body.smsOptIn === true;

    const form = {
      accountType: sessionUser.accountType === 'pro' ? 'pro' : 'particulier',
      firstName,
      lastName,
      email: sessionUser.email || '',
      companyName,
      siret,
      smsOptIn,
    };

    if (!dbConnected) {
      return res.status(503).render('account/profile', {
        title: `Mon profil - ${brand.NAME}`,
        dbConnected,
        errorMessage: "La base de données n'est pas disponible. Impossible d'enregistrer.",
        form,
      });
    }

    if (!firstName || !lastName) {
      return res.status(400).render('account/profile', {
        title: `Mon profil - ${brand.NAME}`,
        dbConnected,
        errorMessage: 'Merci de renseigner votre prénom et votre nom.',
        form,
      });
    }

    if (form.accountType === 'pro' && (!companyName || !siret)) {
      return res.status(400).render('account/profile', {
        title: `Mon profil - ${brand.NAME}`,
        dbConnected,
        errorMessage: 'Pour un compte Pro, merci de renseigner la société et le SIRET.',
        form,
      });
    }

    // Detect SMS opt-in change for RGPD consent tracking
    const currentUser = await User.findById(sessionUser._id).select('smsOptIn').lean();
    const smsFields = { smsOptIn };
    if (currentUser && Boolean(currentUser.smsOptIn) !== smsOptIn) {
      if (smsOptIn) {
        smsFields.smsOptInAt = new Date();
      } else {
        smsFields.smsOptOutAt = new Date();
      }
    }

    const updated = await User.findByIdAndUpdate(
      sessionUser._id,
      {
        $set: {
          firstName,
          lastName,
          companyName: form.accountType === 'pro' ? companyName : '',
          siret: form.accountType === 'pro' ? siret : '',
          ...smsFields,
        },
      },
      { new: true }
    ).lean();

    if (!updated) {
      delete req.session.user;
      return res.redirect('/compte');
    }

    req.session.user = {
      _id: String(updated._id),
      accountType: updated.accountType,
      firstName: updated.firstName,
      lastName: updated.lastName,
      email: updated.email,
      companyName: updated.companyName || '',
      discountPercent: typeof updated.discountPercent === 'number' ? updated.discountPercent : 0,
    };

    req.session.accountType = updated.accountType;

    return res.redirect('/compte/profil');
  } catch (err) {
    return next(err);
  }
}

/* Téléchargement d'un DOCUMENT TECHNIQUE produit (manuel de montage, etc.),
 * réservé à l'acheteur. Accès : admin, OU client connecté propriétaire de la
 * commande, OU magic-link signé (?tk=) — pour que le lien de l'email de
 * confirmation marche aussi pour les commandes invité. Le docId doit appartenir
 * à un produit de CETTE commande. Fichier servi depuis le bucket gated
 * product_docs (jamais exposé par /media). */
async function getProductTechnicalDoc(req, res, next) {
  try {
    const { orderId, docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(docId)) {
      return res.status(404).send('Document introuvable.');
    }
    const order = await Order.findById(orderId).select('userId items').lean();
    if (!order) return res.status(404).send('Commande introuvable.');

    const sessionUser = req.session && req.session.user;
    const isAdmin = !!(req.session && req.session.admin);
    const isOwner = !!(sessionUser && String(sessionUser._id) === String(order.userId));
    const tokenOk = !!(req.query.tk && productDocAccess.verifyToken(String(req.query.tk), orderId, String(order.userId)));
    if (!isAdmin && !isOwner && !tokenOk) {
      if (req.query.tk) return res.status(403).send('Lien invalide ou expiré.');
      return res.redirect(`/compte/connexion?returnTo=${encodeURIComponent(req.originalUrl)}`);
    }

    // Le document doit appartenir à un produit de cette commande.
    const productIds = (order.items || []).map((it) => it.productId).filter(Boolean);
    if (!productIds.length) return res.status(404).send('Document introuvable.');
    const products = await Product.find({ _id: { $in: productIds } }).select('technicalDocs').lean();
    let doc = null;
    for (const p of products) {
      const found = (p.technicalDocs || []).find((d) => String(d._id) === String(docId));
      if (found) { doc = found; break; }
    }
    if (!doc || !doc.fileId) return res.status(404).send('Document introuvable.');

    let info = null;
    try { info = await productDocStorage.findOne(doc.fileId); } catch (_) {}
    res.setHeader('Content-Type', (info && info.contentType) || doc.mime || 'application/pdf');
    if (info && info.length) res.setHeader('Content-Length', info.length);
    // Nom de fichier ASCII-safe pour Content-Disposition (évite ERR_INVALID_CHAR).
    const baseName = String(doc.filename || doc.title || 'document').replace(/\.pdf$/i, '');
    const safeName = baseName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '').slice(0, 120) || 'document';
    res.setHeader('Content-Disposition', `inline; filename="${safeName}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-cache');

    const stream = productDocStorage.openDownloadStream(doc.fileId);
    stream.on('error', () => { if (!res.headersSent) res.status(404).end(); else res.end(); });
    return stream.pipe(res);
  } catch (err) {
    return next(err);
  }
}

async function getOrderDocumentForClient(req, res, next) {
  try {
    const sessionUser = req.session.user;
    const { orderId, docId } = req.params;

    if (!sessionUser || !sessionUser._id) return res.redirect('/compte');
    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(docId)) {
      return res.status(404).send('Document introuvable.');
    }

    // Use MongoDB native query to bypass Mongoose select:false on nested subdocs
    const order = await Order.collection.findOne(
      { _id: new mongoose.Types.ObjectId(orderId), userId: new mongoose.Types.ObjectId(sessionUser._id) },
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
    if (!fileBuffer) return res.status(404).send('Fichier introuvable.');

    const filename = doc.originalName || 'document.pdf';
    res.setHeader('Content-Type', doc.mimeType || 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    return res.send(fileBuffer);
  } catch (err) {
    return next(err);
  }
}

async function getOrderShipmentDocForClient(req, res, next) {
  try {
    const sessionUser = req.session.user;
    const { orderId, shipmentId } = req.params;

    if (!sessionUser || !sessionUser._id) return res.redirect('/compte');
    if (!mongoose.Types.ObjectId.isValid(orderId) || !mongoose.Types.ObjectId.isValid(shipmentId)) {
      return res.status(404).send('Document introuvable.');
    }

    // Use MongoDB native query to bypass Mongoose select:false on nested subdocs
    const order = await Order.collection.findOne(
      { _id: new mongoose.Types.ObjectId(orderId), userId: new mongoose.Types.ObjectId(sessionUser._id) },
      { projection: { shipments: 1 } }
    );
    if (!order) return res.status(404).send('Commande introuvable.');

    const shipment = Array.isArray(order.shipments)
      ? order.shipments.find((s) => s && String(s._id) === String(shipmentId) && s.document)
      : null;

    if (!shipment) return res.status(404).send('Document introuvable.');

    let fileBuffer = shipment.document.fileData
      ? (shipment.document.fileData.buffer || shipment.document.fileData)
      : null;
    if (!fileBuffer && shipment.document.storedPath && fs.existsSync(shipment.document.storedPath)) {
      fileBuffer = fs.readFileSync(shipment.document.storedPath);
    }
    if (!fileBuffer) return res.status(404).send('Fichier introuvable.');

    const filename = shipment.document.originalName || 'document.pdf';
    res.setHeader('Content-Type', shipment.document.mimeType || 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    return res.send(fileBuffer);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getAccount,
  setAccountType,
  getLogin,
  postLogin,
  getRegister,
  postRegister,
  getForgotPassword,
  postForgotPassword,
  getResetPassword,
  postResetPassword,
  postLogout,
  getProfile,
  postProfile,
  getSecurity,
  postSecurity,
  getAddresses,
  postAddAddress,
  postSetDefaultAddress,
  postDeleteAddress,
  getOrdersPage,
  getOrderDetailPage,
  getOrderInvoicePdf,
  getOrderTrackingPage,
  postRepurchaseOrder,
  getInvoicesPage,
  getGaragePage,
  getOrderDocumentForClient,
  getProductTechnicalDoc,
  getOrderShipmentDocForClient,
};
