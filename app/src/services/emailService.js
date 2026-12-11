const {
  buildOrderConfirmationEmail,
  buildConsigneStartEmail,
  buildConsigneReceivedEmail,
  buildConsigneRefundEmail,
  buildShipmentTrackingEmail,
  buildConsigneReminderSoonEmail,
  buildConsigneOverdueEmail,
  buildWelcomeEmail,
  buildGuestAccountCreatedEmail,
  buildResetPasswordEmail,
  buildNewBlogPostEmail,
  buildAbandonedCartReminder1,
  buildAbandonedCartReminder2,
  buildAbandonedCartReminder3,
  buildDeliveryConfirmedEmail,
  buildOrderStatusChangeEmail,
  buildDeliveryEstimateEmail,
  buildCloningLabelEmail,
  buildCloningPieceReceivedEmail,
  buildCloningDoneEmail,
  buildCloningFailedEmail,
  buildRefundIssuedEmail,
} = require('./emailTemplates');

const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');

const { buildOrderInvoicePdfBuffer } = require('./invoicePdf');
const { CATEGORY_MARKETING, CATEGORY_TRANSACTIONAL, isSuppressed } = require('./emailSuppression');
const { traduireEmail, langueDe } = require('./emailI18n');
const { buildLegalPdfBuffer } = require('./legalPdf');
const { getLegalPageBySlug } = require('./legalPages');
const { getSiteUrlFromEnv } = require('./siteUrl');
const brand = require('../config/brand');

function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : value ? String(value).trim() : '';
}

function resolvePublicUrl(baseUrl, rawUrl) {
  const input = getTrimmedString(rawUrl);
  if (!input) return '';
  if (/^https?:\/\//i.test(input)) return input;
  if (!baseUrl) return '';
  const base = String(baseUrl).replace(/\/$/, '');
  if (input.startsWith('/')) return `${base}${input}`;
  return `${base}/${input}`;
}

function readFileIfExists(filePath) {
  try {
    if (!filePath) return null;
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath);
  } catch (err) {
    return null;
  }
}

/* `lang: 'de'` : les AGB allemandes, avec leur Widerrufsbelehrung et le
   Muster-Widerrufsformular. Le client allemand doit les recevoir sur support
   durable avec sa confirmation (Art. 246a § 4 EGBGB) ; il recevait jusqu'ici
   le PDF des CGV françaises. Le PDF fixe de CGV_PDF_PATH est français : il ne
   s'applique qu'au français. */
async function getCgvPdfBuffer({ dbConnected, lang } = {}) {
  const custom = lang === 'de' ? '' : getTrimmedString(process.env.CGV_PDF_PATH);
  if (!custom) {
    try {
      const page = await getLegalPageBySlug({ slug: 'cgv', dbConnected, includeUnpublished: false, lang: lang === 'de' ? 'de' : undefined });
      if (!page) return null;

      const pdf = await buildLegalPdfBuffer({ title: page.title || 'CGV', content: page.content || '' });
      if (pdf && Buffer.isBuffer(pdf) && pdf.length) return pdf;
    } catch (err) {
      // ignore
    }
  }

  if (custom) {
    const abs = path.isAbsolute(custom)
      ? custom
      : path.join(__dirname, '..', '..', custom);
    const buf = readFileIfExists(abs);
    if (buf && Buffer.isBuffer(buf) && buf.length) return buf;
  }

  const fallback = path.join(__dirname, '..', '..', 'public', 'cgv.pdf');
  const fallbackBuf = readFileIfExists(fallback);
  if (fallbackBuf && Buffer.isBuffer(fallbackBuf) && fallbackBuf.length) return fallbackBuf;

  return null;
}

/* « AGB-Autoliva.pdf » pour un client allemand : « CGV » ne lui dit rien. */
function nomFichierCgv(lang) {
  return lang === 'de' ? `AGB-${brand.NAME_SHORT}.pdf` : `CGV-${brand.NAME_SHORT}.pdf`;
}

function getDbConnected() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

async function hydrateUserForEmail(user) {
  if (!user || !user._id) return user;
  if (user.firstName && user.lastName && user.email) return user;
  try {
    const full = await User.findById(user._id)
      .select('_id email firstName lastName companyName siret accountType')
      .lean();
    return full || user;
  } catch (err) {
    return user;
  }
}

async function hydrateOrderForEmail(order) {
  if (!order || !order._id) return order;
  const hasItems = Array.isArray(order.items) && order.items.length;
  const hasTotals = Number.isFinite(order.totalCents);
  if (hasItems && hasTotals) return order;

  try {
    const full = await Order.findById(order._id).lean();
    return full || order;
  } catch (err) {
    return order;
  }
}

async function addProductImagesToOrder({ order, baseUrl } = {}) {
  if (!order || !Array.isArray(order.items) || !order.items.length) return order;

  const ids = order.items
    .map((it) => (it && it.productId ? String(it.productId) : ''))
    .filter(Boolean);

  if (!ids.length) return order;

  try {
    const products = await Product.find({ _id: { $in: ids } })
      .select('_id imageUrl')
      .lean();

    const byId = new Map();
    for (const p of products) {
      byId.set(String(p._id), p);
    }

    const nextItems = order.items.map((it) => {
      if (!it || !it.productId) return it;
      const p = byId.get(String(it.productId));
      const resolved = p && p.imageUrl ? resolvePublicUrl(baseUrl, p.imageUrl) : '';
      return { ...it, imageUrl: resolved };
    });

    return { ...order, items: nextItems };
  } catch (err) {
    return order;
  }
}

function getMailerSendApiKey() {
  return getTrimmedString(process.env.MAILERSEND_API_KEY);
}

function getBaseUrl() {
  return getSiteUrlFromEnv() || brand.SITE_URL;
}

function commercialReplyTo() {
  return brand.EMAIL_CONTACT ? { email: brand.EMAIL_CONTACT, name: brand.NAME } : null;
}

function resolveToEmail(toEmail) {
  const original = getTrimmedString(toEmail);
  const forced = getTrimmedString(process.env.MAIL_FORCE_TO);
  if (forced) return { toEmail: forced, forcedFrom: original || null };

  const isProd = process.env.NODE_ENV === 'production';
  const testTo = getTrimmedString(process.env.MAIL_TEST_TO);
  if (!isProd && testTo) return { toEmail: testTo, forcedFrom: original || null };

  return { toEmail: original, forcedFrom: null };
}

function getFrom() {
  return {
    email: getTrimmedString(process.env.MAIL_FROM_EMAIL),
    name: getTrimmedString(process.env.MAIL_FROM_NAME) || brand.NAME,
  };
}

async function sendEmail({ toEmail, subject, html, text, attachments, replyTo, lang, sansSuivi, category } = {}) {
  /* Point de passage UNIQUE de tous les e-mails : c'est ici, et nulle part
     ailleurs, que la version allemande est produite. Les gabarits restent
     français ; seuls les nœuds de texte du HTML rendu sont substitués, jamais
     l'intérieur d'une balise. Une chaîne absente de la table reste en
     français — pas de trou, pas de texte inventé. */
  if (lang === 'de' || lang === 'en') {
    const traduit = traduireEmail({ subject, html, text }, lang);
    subject = traduit.subject;
    html = traduit.html;
    text = traduit.text;
  }

  const apiKey = getMailerSendApiKey();
  const from = getFrom();

  if (!apiKey) {
    console.error('MAILERSEND_API_KEY manquant : email non envoyé');
    return { ok: false, reason: 'missing_api_key' };
  }
  if (!from.email) {
    console.error('MAIL_FROM_EMAIL manquant : email non envoyé');
    return { ok: false, reason: 'missing_from_email' };
  }

  // Garde-fou opt-out : vérifié sur l'adresse réelle du destinataire, avant
  // tout envoi, pour qu'aucun appelant ne puisse le contourner. Les e-mails
  // marketing sont bloqués dès qu'une suppression existe ; les transactionnels
  // ne le sont qu'en portée 'all'.
  const emailCategory = category === CATEGORY_MARKETING ? CATEGORY_MARKETING : CATEGORY_TRANSACTIONAL;
  const suppression = await isSuppressed(toEmail, emailCategory);
  if (suppression.blocked) {
    console.log(
      `[emailService] Envoi bloqué (opt-out ${suppression.scope}) — ${emailCategory} — ${getTrimmedString(subject) || 'sans objet'}`
    );
    return { ok: false, reason: 'suppressed', scope: suppression.scope };
  }

  const resolved = resolveToEmail(toEmail);
  if (!resolved.toEmail) {
    console.error('Destinataire manquant : email non envoyé');
    return { ok: false, reason: 'missing_to_email' };
  }

  const safeSubject = getTrimmedString(subject) || 'Message';
  const finalSubject = resolved.forcedFrom ? `[DEV] ${safeSubject}` : safeSubject;

  const payload = {
    from: { email: from.email, name: from.name },
    to: [{ email: resolved.toEmail }],
    subject: finalSubject,
    html: typeof html === 'string' && html.trim() ? html : undefined,
    text: typeof text === 'string' && text.trim() ? text : undefined,
  };

  /* `sansSuivi` : coupe le suivi POUR CE MESSAGE, sans toucher aux réglages
     du compte (ils restent actifs pour les autres e-mails).
     Deux raisons, toutes deux visibles par le client :
      - le suivi des CLICS réécrit chaque lien vers un domaine de redirection
        MailerSend. Dans un e-mail en texte brut, l'URL est lue telle quelle :
        on enverrait un lien qui ne ressemble pas à autoliva.com, c'est-à-dire
        exactement ce qu'on apprend aux gens à ne pas cliquer ;
      - le suivi des OUVERTURES injecte un pixel image, signal classique de
        l'onglet Promotions.
     Clés validées par l'API : track_clicks, track_opens, track_content. */
  if (sansSuivi) {
    payload.settings = { track_clicks: false, track_opens: false };
  }

  // Reply-To header (MailerSend accepts an array of { email, name })
  if (replyTo) {
    if (Array.isArray(replyTo) && replyTo.length) {
      payload.reply_to = replyTo.filter((r) => r && r.email).map((r) => ({
        email: r.email,
        ...(r.name ? { name: r.name } : {}),
      }));
    } else if (typeof replyTo === 'object' && replyTo.email) {
      payload.reply_to = [{ email: replyTo.email, ...(replyTo.name ? { name: replyTo.name } : {}) }];
    } else if (typeof replyTo === 'string' && replyTo.trim()) {
      payload.reply_to = [{ email: replyTo.trim() }];
    }
    if (payload.reply_to && !payload.reply_to.length) delete payload.reply_to;
  }

  if (Array.isArray(attachments) && attachments.length) {
    payload.attachments = attachments
      .filter((a) => a && typeof a.filename === 'string' && a.filename.trim() && typeof a.content === 'string' && a.content.trim())
      .map((a) => ({
        filename: a.filename.trim(),
        content: a.content.trim(),
        disposition: a.disposition === 'inline' ? 'inline' : 'attachment',
      }));

    if (!payload.attachments.length) {
      delete payload.attachments;
    }
  }

  try {
    const res = await fetch('https://api.mailersend.com/v1/email', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (res.status === 202) {
      return { ok: true, forcedFrom: resolved.forcedFrom };
    }

    const bodyText = await res.text();
    console.error('MailerSend email refusé :', res.status, res.statusText, bodyText ? bodyText.slice(0, 1200) : '');
    return { ok: false, reason: 'mailersend_error', status: res.status };
  } catch (err) {
    console.error('MailerSend erreur envoi email :', err && err.message ? err.message : err);
    return { ok: false, reason: 'network_error' };
  }
}

async function sendOrderConfirmationEmail({ order, user } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();

  const fullUser = await hydrateUserForEmail(user);
  const fullOrder = await hydrateOrderForEmail(order);
  const orderWithImages = await addProductImagesToOrder({ order: fullOrder, baseUrl });

  const attachments = [];
  let hasInvoice = false;
  let hasCgv = false;

  /* ── Pourquoi le particulier ne reçoit PAS sa facture ici ────────────────
   *
   * La pièce est SOURCÉE APRÈS la vente : au moment du paiement, on ignore
   * encore chez quel fournisseur on l'achètera, donc sous quel régime de TVA
   * (normal 20 % ou marge, art. 297 A du CGI). Envoyer la facture maintenant,
   * c'est graver un régime qu'on ne connaît pas — et le corriger ensuite
   * imposerait un avoir, alors que le client a déjà le PDF dans sa boîte mail.
   *
   * Le mail d'EXPÉDITION joint déjà la même facture (sendShipmentTrackingEmail).
   * Elle part donc après l'achat fournisseur, au bon régime du premier coup.
   * Délai médian paiement → expédition mesuré : 5,7 jours.
   *
   * C'est légal parce qu'il n'y a AUCUNE obligation de facturer un particulier
   * (BOI-TVA-DECLA-30-20-10-10 § 20) — 68 % du chiffre d'affaires.
   *
   * ⚠ Le PRO, lui, la reçoit immédiatement : la facture lui est obligatoire
   * (art. 289 I-1-a CGI) et il en a besoin pour déduire sa TVA. Il est de toute
   * façon toujours facturé au régime normal — la marge ne fait apparaître
   * aucune TVA (art. 297 E) et lui retirerait sa déduction.
   *
   * La facture reste accessible à tout moment depuis l'espace client : elle est
   * regénérée à la demande, jamais figée dans un fichier.
   */
  const estPro = String((orderWithImages && orderWithImages.accountType) || '').toLowerCase() === 'pro';

  if (estPro) {
    try {
      const invoiceBuffer = await buildOrderInvoicePdfBuffer({ order: orderWithImages, user: fullUser });
      if (invoiceBuffer && Buffer.isBuffer(invoiceBuffer) && invoiceBuffer.length) {
        const number = orderWithImages && orderWithImages.number ? String(orderWithImages.number).trim() : '';
        const filename = number ? `Facture-${number}.pdf` : 'Facture.pdf';
        attachments.push({ filename, content: invoiceBuffer.toString('base64'), disposition: 'attachment' });
        hasInvoice = true;
      }
    } catch (err) {
      console.warn('Facture PDF: génération impossible');
    }
  }

  const langueCgv = langueDe({ order, user });
  const cgvBuffer = await getCgvPdfBuffer({ dbConnected: getDbConnected(), lang: langueCgv });
  if (cgvBuffer && Buffer.isBuffer(cgvBuffer) && cgvBuffer.length) {
    attachments.push({ filename: nomFichierCgv(langueCgv), content: cgvBuffer.toString('base64'), disposition: 'attachment' });
    hasCgv = true;
  }

  // Documents techniques des produits commandés : liens de téléchargement signés
  // (magic-link), valables même sans connexion (commandes invité).
  let technicalDocLinks = [];
  try {
    const Product = require('../models/Product');
    const productDocAccess = require('./productDocAccess');
    const items = Array.isArray(orderWithImages.items) ? orderWithImages.items : [];
    const productIds = items.map((it) => it.productId).filter(Boolean);
    if (productIds.length) {
      const products = await Product.find({ _id: { $in: productIds } }).select('name technicalDocs').lean();
      const oid = String(orderWithImages._id);
      const subject = String(orderWithImages.userId || (fullUser && fullUser._id) || '');
      for (const p of products) {
        for (const d of (Array.isArray(p.technicalDocs) ? p.technicalDocs : [])) {
          if (!d || !d.fileId) continue;
          technicalDocLinks.push({
            title: (d.title && String(d.title).trim()) || d.filename || 'Document technique',
            productName: p.name || '',
            url: productDocAccess.buildDownloadUrl(baseUrl, oid, d._id, subject),
          });
        }
      }
    }
  } catch (err) {
    console.warn('[order-email] technicalDocs:', err && err.message);
  }

  const built = buildOrderConfirmationEmail({
    order: orderWithImages,
    user: fullUser,
    baseUrl,
    technicalDocs: technicalDocLinks,
    meta: { hasInvoice, hasCgv },
  });
  return sendEmail({
    lang: langueDe({ order, user }),
    toEmail: fullUser.email,
    subject: built.subject,
    html: built.html,
    text: built.text,
    attachments,
    replyTo: commercialReplyTo(),
  });
}

async function sendConsigneStartEmail({ order, user } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const built = buildConsigneStartEmail({ order, user, baseUrl });
  if (!built) return { ok: false, reason: 'no_consigne' };
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang: langueDe({ order, user }) });
}

async function sendConsigneReceivedEmail({ order, user } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const built = buildConsigneReceivedEmail({ order, user, baseUrl });
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang: langueDe({ order, user }) });
}

async function sendConsigneRefundEmail({ order, user, amountCents, method } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const built = buildConsigneRefundEmail({ order, user, amountCents, method, baseUrl });
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang: langueDe({ order, user }) });
}

async function sendShipmentTrackingEmail({ order, user, shipment } = {}) {
  if (!order || !user || !user.email || !shipment) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();

  const fullUser = await hydrateUserForEmail(user);
  const fullOrder = await hydrateOrderForEmail(order);
  const orderWithImages = await addProductImagesToOrder({ order: fullOrder, baseUrl });

  const attachments = [];
  let hasInvoice = false;
  let hasCgv = false;

  try {
    const invoiceBuffer = await buildOrderInvoicePdfBuffer({ order: orderWithImages, user: fullUser });
    if (invoiceBuffer && Buffer.isBuffer(invoiceBuffer) && invoiceBuffer.length) {
      const number = orderWithImages && orderWithImages.number ? String(orderWithImages.number).trim() : '';
      const filename = number ? `Facture-${number}.pdf` : 'Facture.pdf';
      attachments.push({ filename, content: invoiceBuffer.toString('base64'), disposition: 'attachment' });
      hasInvoice = true;
    }
  } catch (err) {
    console.warn('Facture PDF: génération impossible (expédition)');
  }

  const langueCgv = langueDe({ order, user });
  const cgvBuffer = await getCgvPdfBuffer({ dbConnected: getDbConnected(), lang: langueCgv });
  if (cgvBuffer && Buffer.isBuffer(cgvBuffer) && cgvBuffer.length) {
    attachments.push({ filename: nomFichierCgv(langueCgv), content: cgvBuffer.toString('base64'), disposition: 'attachment' });
    hasCgv = true;
  }

  const built = buildShipmentTrackingEmail({
    order: orderWithImages,
    user: fullUser,
    shipment,
    baseUrl,
    meta: { hasInvoice, hasCgv },
  });
  return sendEmail({
    lang: langueDe({ order, user }),
    toEmail: fullUser.email,
    subject: built.subject,
    html: built.html,
    text: built.text,
    attachments,
    replyTo: commercialReplyTo(),
  });
}

async function sendConsigneReminderSoonEmail({ order, user } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const built = buildConsigneReminderSoonEmail({ order, user, baseUrl });
  if (!built) return { ok: false, reason: 'no_consigne' };
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang: langueDe({ order, user }) });
}

async function sendConsigneOverdueEmail({ order, user } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const built = buildConsigneOverdueEmail({ order, user, baseUrl });
  if (!built) return { ok: false, reason: 'no_consigne' };
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang: langueDe({ order, user }) });
}

async function sendWelcomeEmail({ user } = {}) {
  if (!user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const built = buildWelcomeEmail({ user, baseUrl });
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text , lang: langueDe({ user }) });
}

async function sendGuestAccountCreatedEmail({ user, resetUrl } = {}) {
  if (!user || !user.email) return { ok: false, reason: 'missing_data' };
  const url = getTrimmedString(resetUrl);
  if (!url) return { ok: false, reason: 'missing_reset_url' };
  const baseUrl = getBaseUrl();
  const built = buildGuestAccountCreatedEmail({ user, resetUrl: url, baseUrl });
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text , lang: langueDe({ user }) });
}

async function sendResetPasswordEmail({ user, resetUrl } = {}) {
  if (!user || !user.email) return { ok: false, reason: 'missing_data' };
  const url = getTrimmedString(resetUrl);
  if (!url) return { ok: false, reason: 'missing_reset_url' };
  const baseUrl = getBaseUrl();
  const built = buildResetPasswordEmail({ user, resetUrl: url, baseUrl });
  return sendEmail({ toEmail: user.email, subject: built.subject, html: built.html, text: built.text , lang: langueDe({ user }) });
}

async function sendNewBlogPostToSubscribers({ post, baseUrl } = {}) {
  const NewsletterSubscriber = require('../models/NewsletterSubscriber');
  const resolvedBaseUrl = getTrimmedString(baseUrl) || getSiteUrlFromEnv() || '';
  const email = buildNewBlogPostEmail({ post, baseUrl: resolvedBaseUrl });
  if (!email || !email.subject) return { sent: 0, errors: 0 };

  let subscribers = [];
  try {
    subscribers = await NewsletterSubscriber.find({ status: 'active', unsubscribedAt: null })
      .select('email')
      .limit(500)
      .lean();
  } catch (err) {
    console.error('[Newsletter] Erreur lecture abonnés :', err.message);
    return { sent: 0, errors: 1 };
  }

  if (!subscribers.length) {
    console.log('[Newsletter] Aucun abonné actif — email non envoyé');
    return { sent: 0, errors: 0 };
  }

  let sent = 0;
  let errors = 0;

  for (const sub of subscribers) {
    try {
      const result = await sendEmail({
        toEmail: sub.email,
        subject: email.subject,
        html: email.html,
        text: email.text,
        category: CATEGORY_MARKETING,
      });
      if (result && result.reason === 'suppressed') {
        // Désinscrit : ce n'est pas une erreur, on passe au suivant.
      } else if (result && result.ok) {
        sent++;
      } else {
        errors++;
        console.error('[Newsletter] Échec envoi à', sub.email, result && result.reason ? result.reason : '');
      }
    } catch (err) {
      errors++;
      console.error('[Newsletter] Erreur envoi à', sub.email, err.message);
    }

    // Rate limiting — 100ms entre chaque envoi
    if (subscribers.indexOf(sub) < subscribers.length - 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  console.log(`[Newsletter] Envoi terminé : ${sent} envoyés, ${errors} erreurs sur ${subscribers.length} abonnés`);
  return { sent, errors };
}

async function sendAbandonedCartReminder({ cart, reminderNumber, promoCode } = {}) {
  if (!cart || !cart.email) return { ok: false, reason: 'missing_data' };

  const baseUrl = getBaseUrl();
  const num = Number(reminderNumber) || 1;

  let built;
  if (num === 1) {
    built = buildAbandonedCartReminder1({ cart, baseUrl });
  } else if (num === 2) {
    built = buildAbandonedCartReminder2({ cart, baseUrl });
  } else {
    built = buildAbandonedCartReminder3({ cart, baseUrl, promoCode });
  }

  if (!built) return { ok: false, reason: 'build_failed' };

  return sendEmail({
    lang: langueDe({ lead: cart }),
    toEmail: cart.email,
    subject: built.subject,
    html: built.html,
    text: built.text,
    category: CATEGORY_MARKETING,
  });
}

async function sendDeliveryConfirmedEmail({ order, user } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();

  const fullUser = await hydrateUserForEmail(user);
  const fullOrder = await hydrateOrderForEmail(order);
  const orderWithImages = await addProductImagesToOrder({ order: fullOrder, baseUrl });

  const built = buildDeliveryConfirmedEmail({ order: orderWithImages, user: fullUser, baseUrl });
  return sendEmail({ toEmail: fullUser.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang: langueDe({ order, user: fullUser }) });
}

async function sendOrderStatusChangeEmail({ order, user, newStatus, message } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();

  const fullUser = await hydrateUserForEmail(user);

  const built = buildOrderStatusChangeEmail({ order, user: fullUser, newStatus, message, baseUrl });
  return sendEmail({ toEmail: fullUser.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang: langueDe({ order, user: fullUser }) });
}

/**
 * Date de livraison annoncée au client (liste des commandes).
 * @param {{ order, user, date: string, changement?: boolean }} params  date AAAA-MM-JJ
 */
async function sendDeliveryEstimateEmail({ order, user, date, changement = false } = {}) {
  if (!order || !user || !user.email || !date) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const fullUser = await hydrateUserForEmail(user);
  /* La réhydratation ne relit pas `lang` : on garde celle du compte transmis. */
  const lang = langueDe({ order, user: { lang: (fullUser && fullUser.lang) || user.lang } });
  const built = buildDeliveryEstimateEmail({ order, user: fullUser, date, changement, baseUrl, lang });
  return sendEmail({ toEmail: fullUser.email, subject: built.subject, html: built.html, text: built.text, replyTo: commercialReplyTo(), lang });
}

/**
 * Logs an email send event to the Order.emailsSent array.
 * Non-blocking — errors are swallowed so they never break the caller.
 *
 * @param {Object} params
 * @param {string|ObjectId} params.orderId  - Mongo Order _id
 * @param {string} params.emailType         - e.g. 'order_confirmation', 'shipment_tracking', etc.
 * @param {string} params.recipientEmail    - recipient email address
 * @param {Object} params.result            - the return value of sendEmail()
 */
async function logEmailSent({ orderId, emailType, recipientEmail, result } = {}) {
  if (!orderId || !emailType) return;
  try {
    const entry = {
      type: emailType,
      sentAt: new Date(),
      recipientEmail: getTrimmedString(recipientEmail),
      status: result && result.ok ? 'sent' : 'failed',
      reason: result && !result.ok && result.reason ? String(result.reason) : '',
    };

    await Order.updateOne(
      { _id: orderId },
      { $push: { emailsSent: entry } }
    );
  } catch (err) {
    console.error('[email-log] Erreur logging email:', err && err.message ? err.message : err);
  }
}

async function sendCloningLabelEmail({ order, user, labelPdfBuffer } = {}) {
  if (!order || !user || !user.email) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();

  const fullUser = await hydrateUserForEmail(user);
  const fullOrder = await hydrateOrderForEmail(order);

  const attachments = [];
  if (labelPdfBuffer && Buffer.isBuffer(labelPdfBuffer) && labelPdfBuffer.length) {
    const number = fullOrder && fullOrder.number ? String(fullOrder.number).trim() : '';
    const filename = number ? `Etiquette-recuperation-${number}.pdf` : 'Etiquette-recuperation.pdf';
    attachments.push({ filename, content: labelPdfBuffer.toString('base64'), disposition: 'attachment' });
  }

  const built = buildCloningLabelEmail({ order: fullOrder, user: fullUser, baseUrl });
  if (!built) return { ok: false, reason: 'template_failed' };

  const result = await sendEmail({
    lang: langueDe({ order, user }),
    toEmail: fullUser.email,
    subject: built.subject,
    html: built.html,
    text: built.text,
    attachments,
    replyTo: commercialReplyTo(),
  });

  await logEmailSent({
    orderId: fullOrder._id,
    emailType: 'cloning_label',
    recipientEmail: fullUser.email,
    result,
  });

  return result;
}

async function sendCloningStepEmail({ order, user, step } = {}) {
  if (!order || !user || !user.email || !step) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();

  const fullUser = await hydrateUserForEmail(user);
  const fullOrder = await hydrateOrderForEmail(order);

  const builders = {
    piece_received: buildCloningPieceReceivedEmail,
    cloning_done: buildCloningDoneEmail,
    cloning_failed: buildCloningFailedEmail,
  };

  const builder = builders[step];
  if (!builder) return { ok: false, reason: 'unknown_step' };

  const built = builder({ order: fullOrder, user: fullUser, baseUrl });
  if (!built) return { ok: false, reason: 'template_failed' };

  const result = await sendEmail({
    lang: langueDe({ order, user }),
    toEmail: fullUser.email,
    subject: built.subject,
    html: built.html,
    text: built.text,
    replyTo: commercialReplyTo(),
  });

  await logEmailSent({
    orderId: fullOrder._id,
    emailType: `cloning_${step}`,
    recipientEmail: fullUser.email,
    result,
  });

  return result;
}

/**
 * Envoie un email "remboursement émis" au client, avec PDF d'avoir en pièce
 * jointe si fourni.
 */
async function sendRefundIssuedEmail({ order, user, refund, creditNote, creditNotePdfBuffer } = {}) {
  if (!order || !user || !user.email || !refund) return { ok: false, reason: 'missing_data' };
  const baseUrl = getBaseUrl();
  const built = buildRefundIssuedEmail({ order, user, refund, creditNote, baseUrl });
  const attachments = [];
  if (creditNotePdfBuffer && Buffer.isBuffer(creditNotePdfBuffer) && creditNotePdfBuffer.length) {
    const number = creditNote && creditNote.number ? String(creditNote.number).trim() : '';
    const filename = number ? `Avoir-${number}.pdf` : 'Avoir.pdf';
    attachments.push({ filename, content: creditNotePdfBuffer.toString('base64'), disposition: 'attachment' });
  }
  return sendEmail({
    lang: langueDe({ order, user }),
    toEmail: user.email,
    subject: built.subject,
    html: built.html,
    text: built.text,
    attachments,
    replyTo: commercialReplyTo(),
  });
}

module.exports = {
  sendEmail,
  sendOrderConfirmationEmail,
  sendConsigneStartEmail,
  sendConsigneReceivedEmail,
  sendConsigneRefundEmail,
  sendShipmentTrackingEmail,
  sendConsigneReminderSoonEmail,
  sendConsigneOverdueEmail,
  sendWelcomeEmail,
  sendGuestAccountCreatedEmail,
  sendResetPasswordEmail,
  sendNewBlogPostToSubscribers,
  sendAbandonedCartReminder,
  sendDeliveryConfirmedEmail,
  sendOrderStatusChangeEmail,
  sendDeliveryEstimateEmail,
  sendCloningLabelEmail,
  sendCloningStepEmail,
  sendRefundIssuedEmail,
  logEmailSent,
};
