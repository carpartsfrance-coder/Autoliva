const mongoose = require('mongoose');

const emailService = require('../services/emailService');
const { getPublicBaseUrlFromReq } = require('../services/productPublic');
const { buildHreflangSet, t } = require('../services/i18n');
const { track: trackEvent, rememberEmail } = require('../services/eventTracker');
const { captureContactLead } = require('../services/leadCapture');
const leadSpamFilter = require('../services/leadSpamFilter');
const formTimestamp = require('../services/formTimestamp');
const brand = require('../config/brand');

function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : value ? String(value).trim() : '';
}

function normalizeEmail(value) {
  const input = getTrimmedString(value).toLowerCase();
  if (!input) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) return '';
  return input;
}

function normalizePhone(value) {
  const input = getTrimmedString(value);
  if (!input) return '';
  const cleaned = input.replace(/[^+0-9]/g, '');
  return cleaned.slice(0, 24);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const IP_BUCKETS = new Map();

function getClientIp(req) {
  const xfwd = req && req.headers ? req.headers['x-forwarded-for'] : null;
  const fromHeader = Array.isArray(xfwd) ? xfwd[0] : typeof xfwd === 'string' ? xfwd.split(',')[0] : '';
  const candidate = getTrimmedString(fromHeader) || (req && req.ip ? String(req.ip) : '');
  return candidate || 'unknown';
}

function isRateLimited(req) {
  const now = Date.now();
  const ip = getClientIp(req);
  const entry = IP_BUCKETS.get(ip);

  if (!entry || typeof entry.resetAt !== 'number' || now >= entry.resetAt) {
    IP_BUCKETS.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return false;
  }

  entry.count += 1;
  if (entry.count > 12) return true;
  return false;
}

function getContactToEmail() {
  const fromEnv = getTrimmedString(process.env.CONTACT_FORM_TO_EMAIL);
  if (fromEnv) return fromEnv;
  return brand.EMAIL_CONTACT;
}

function buildContactJsonLd({ baseUrl, mode } = {}) {
  const safeBase = getTrimmedString(baseUrl).replace(/\/$/, '');
  const path = mode === 'devis' ? '/devis' : '/contact';
  const url = safeBase ? `${safeBase}${path}` : path;
  const name = mode === 'devis' ? `Demande de devis - ${brand.NAME}` : `Contact - ${brand.NAME}`;

  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'ContactPage',
    url,
    name,
  });
}

function buildInitialForm({ req, mode } = {}) {
  const q = req && req.query && typeof req.query === 'object' ? req.query : {};

  const presetSubject = mode === 'devis'
    ? 'devis'
    : (getTrimmedString(q.subject) || 'question');

  return {
    subject: presetSubject,
    firstName: getTrimmedString(q.firstName),
    lastName: getTrimmedString(q.lastName),
    email: getTrimmedString(q.email),
    phone: getTrimmedString(q.phone),
    vin: getTrimmedString(q.vin),
    plate: getTrimmedString(q.plate),
    vehicle: getTrimmedString(q.vehicle),
    partRef: getTrimmedString(q.partRef),
    message: getTrimmedString(q.message),
    website: '',
  };
}

async function getContactPage(req, res, next) {
  try {
    /* Marque l'affichage du formulaire. Son ABSENCE au moment de l'envoi
       signale un robot qui poste directement sans jamais ouvrir la page —
       un des signaux du filtre anti-spam (services/leadSpamFilter.js). */
    formTimestamp.poser(res);
    const dbConnected = mongoose.connection.readyState === 1;
    const baseUrl = getPublicBaseUrlFromReq(req);
    const langPrefix = require('../config/langues').prefixe(req.lang);
    const pathWithoutLang = res.locals.currentPathWithoutLang || req.path;
    const hreflang = buildHreflangSet(baseUrl, pathWithoutLang);

    const rawMode = getTrimmedString(req.query && req.query.type);
    const mode = rawMode === 'devis' ? 'devis' : 'contact';

    if (req.session && typeof req.session === 'object') {
    }

    const title = `${t(req.lang, mode === 'devis' ? 'contact.titleDevis' : 'contact.titleContact')} - ${brand.NAME}`;

    const metaDescription = t(req.lang, mode === 'devis' ? 'contact.metaDevis' : 'contact.metaContact', { brand: brand.NAME });

    const canonicalPath = mode === 'devis' ? '/devis' : '/contact';
    const canonicalUrl = baseUrl ? `${baseUrl}${langPrefix}${canonicalPath}` : `${langPrefix}${canonicalPath}`;

    return res.render('contact/index', {
      title,
      metaDescription,
      canonicalUrl,
      ...hreflang,
      ogTitle: title,
      ogDescription: metaDescription,
      ogUrl: canonicalUrl,
      ogType: 'website',
      jsonLd: buildContactJsonLd({ baseUrl, mode }),
      dbConnected,
      mode,
      errorMessage: null,
      successMessage: null,
      form: buildInitialForm({ req, mode }),
    });
  } catch (err) {
    return next(err);
  }
}

async function postContact(req, res, next) {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const baseUrl = getPublicBaseUrlFromReq(req);
    const langPrefix = require('../config/langues').prefixe(req.lang);
    const pathWithoutLang = res.locals.currentPathWithoutLang || req.path;
    const hreflang = buildHreflangSet(baseUrl, pathWithoutLang);

    const rawMode = getTrimmedString(req.body && req.body.mode);
    const mode = rawMode === 'devis' ? 'devis' : 'contact';

    const form = {
      subject: getTrimmedString(req.body && req.body.subject) || (mode === 'devis' ? 'devis' : 'question'),
      firstName: getTrimmedString(req.body && req.body.firstName),
      lastName: getTrimmedString(req.body && req.body.lastName),
      email: getTrimmedString(req.body && req.body.email),
      phone: getTrimmedString(req.body && req.body.phone),
      vin: getTrimmedString(req.body && req.body.vin),
      plate: getTrimmedString(req.body && req.body.plate),
      vehicle: getTrimmedString(req.body && req.body.vehicle),
      partRef: getTrimmedString(req.body && req.body.partRef),
      message: getTrimmedString(req.body && req.body.message),
      website: getTrimmedString(req.body && req.body.website),
    };

    const title = `${t(req.lang, mode === 'devis' ? 'contact.titleDevis' : 'contact.titleContact')} - ${brand.NAME}`;

    const metaDescription = t(req.lang, mode === 'devis' ? 'contact.metaDevis' : 'contact.metaContact', { brand: brand.NAME });

    const canonicalPath = mode === 'devis' ? '/devis' : '/contact';
    const canonicalUrl = baseUrl ? `${baseUrl}${langPrefix}${canonicalPath}` : `${langPrefix}${canonicalPath}`;

    /* ── Filtre anti-spam ──────────────────────────────────────────────────
     * Le champ-piège `website` ci-dessous ne suffit plus : le robot observé en
     * 09/2026 ne remplit que les champs qu'il reconnaît, et tourne sur des
     * dizaines d'IP (donc jamais le limiteur). Il a déposé 73 faux contacts
     * sur 191, soit 38 % de cette source.
     *
     * Même traitement que le piège : on répond « message envoyé ». Dire
     * « rejeté » à un robot lui apprend à changer de gabarit ; le laisser
     * croire qu'il a réussi le laisse parler dans le vide. */
    const signauxSpam = leadSpamFilter.signaux({
      firstName: form.firstName,
      lastName: form.lastName,
      phone: form.phone,
      message: form.message,
      vehicle: form.vehicle,
      plate: form.plate,
      ref: form.partRef,
      hasFormTimestamp: formTimestamp.lire(req) !== null,
    });
    if (form.website || leadSpamFilter.suffisant(signauxSpam)) {
      if (!form.website) {
        console.warn('[contact] spam écarté —', signauxSpam.join('+'), '|', String(form.email || '').slice(0, 60));
      }
      return res.render('contact/index', {
        title,
        metaDescription,
        canonicalUrl,
        ...hreflang,
        ogTitle: title,
        ogDescription: metaDescription,
        ogUrl: canonicalUrl,
        ogType: 'website',
        jsonLd: buildContactJsonLd({ baseUrl, mode }),
        dbConnected,
        mode,
        errorMessage: null,
        successMessage: t(req.lang, 'contact.msgSent'),
        form: buildInitialForm({ req: { query: {} }, mode }),
      });
    }

    if (isRateLimited(req)) {
      return res.status(429).render('contact/index', {
        title,
        metaDescription,
        canonicalUrl,
        ...hreflang,
        ogTitle: title,
        ogDescription: metaDescription,
        ogUrl: canonicalUrl,
        ogType: 'website',
        jsonLd: buildContactJsonLd({ baseUrl, mode }),
        dbConnected,
        mode,
        errorMessage: t(req.lang, 'contact.msgTooMany'),
        successMessage: null,
        form,
      });
    }

    const sessionTs = formTimestamp.lire(req) || 0;
    if (sessionTs && Date.now() - sessionTs < 600) {
      return res.status(400).render('contact/index', {
        title,
        metaDescription,
        canonicalUrl,
        ...hreflang,
        ogTitle: title,
        ogDescription: metaDescription,
        ogUrl: canonicalUrl,
        ogType: 'website',
        jsonLd: buildContactJsonLd({ baseUrl, mode }),
        dbConnected,
        mode,
        errorMessage: t(req.lang, 'contact.msgWaitSecond'),
        successMessage: null,
        form,
      });
    }

    const email = normalizeEmail(form.email);
    if (!email) {
      return res.status(400).render('contact/index', {
        title,
        metaDescription,
        canonicalUrl,
        ...hreflang,
        ogTitle: title,
        ogDescription: metaDescription,
        ogUrl: canonicalUrl,
        ogType: 'website',
        jsonLd: buildContactJsonLd({ baseUrl, mode }),
        dbConnected,
        mode,
        errorMessage: t(req.lang, 'contact.msgInvalidEmail'),
        successMessage: null,
        form,
      });
    }

    if (!form.message || form.message.length < 8) {
      return res.status(400).render('contact/index', {
        title,
        metaDescription,
        canonicalUrl,
        ...hreflang,
        ogTitle: title,
        ogDescription: metaDescription,
        ogUrl: canonicalUrl,
        ogType: 'website',
        jsonLd: buildContactJsonLd({ baseUrl, mode }),
        dbConnected,
        mode,
        errorMessage: t(req.lang, 'contact.msgTooShort'),
        successMessage: null,
        form,
      });
    }

    const firstName = form.firstName;
    const lastName = form.lastName;
    const displayName = [firstName, lastName].filter(Boolean).join(' ').trim() || email;
    const phone = normalizePhone(form.phone);

    const safeSubjectType = form.subject || (mode === 'devis' ? 'devis' : 'question');

    const subjectLabelByValue = {
      question: 'Question',
      compatibilite: 'Compatibilité / Référence',
      commande: 'Commande / Livraison',
      devis: 'Demande de devis',
      autre: 'Autre',
    };

    const subjectLabel = subjectLabelByValue[safeSubjectType] || 'Message';

    const internalSubject = `${mode === 'devis' ? 'Demande de devis' : 'Contact'} - ${subjectLabel} - ${displayName}`.slice(0, 160);

    const safeMessage = escapeHtml(form.message).replace(/\r?\n/g, '<br/>');

    const html = `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111827;">
        <h2 style="margin:0 0 8px 0;">${mode === 'devis' ? 'Demande de devis' : 'Message contact'}</h2>
        <p style="margin:0 0 12px 0;"><strong>Sujet :</strong> ${escapeHtml(subjectLabel)}</p>
        <p style="margin:0 0 12px 0;"><strong>Nom :</strong> ${escapeHtml(displayName)}</p>
        <p style="margin:0 0 12px 0;"><strong>Email :</strong> ${escapeHtml(email)}</p>
        ${phone ? `<p style="margin:0 0 12px 0;"><strong>Téléphone :</strong> ${escapeHtml(phone)}</p>` : ''}
        ${form.vin ? `<p style="margin:0 0 12px 0;"><strong>VIN :</strong> ${escapeHtml(form.vin)}</p>` : ''}
        ${form.plate ? `<p style="margin:0 0 12px 0;"><strong>Immatriculation :</strong> ${escapeHtml(form.plate)}</p>` : ''}
        ${form.vehicle ? `<p style="margin:0 0 12px 0;"><strong>Véhicule :</strong> ${escapeHtml(form.vehicle)}</p>` : ''}
        ${form.partRef ? `<p style="margin:0 0 12px 0;"><strong>Référence pièce :</strong> ${escapeHtml(form.partRef)}</p>` : ''}
        <hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0;"/>
        <div style="font-size:14px;">
          ${safeMessage}
        </div>
      </div>
    `.trim();

    const textLines = [];
    textLines.push(mode === 'devis' ? 'Demande de devis' : 'Message contact');
    textLines.push(`Sujet: ${subjectLabel}`);
    textLines.push(`Nom: ${displayName}`);
    textLines.push(`Email: ${email}`);
    if (phone) textLines.push(`Téléphone: ${phone}`);
    if (form.vin) textLines.push(`VIN: ${form.vin}`);
    if (form.plate) textLines.push(`Immatriculation: ${form.plate}`);
    if (form.vehicle) textLines.push(`Véhicule: ${form.vehicle}`);
    if (form.partRef) textLines.push(`Référence pièce: ${form.partRef}`);
    textLines.push('');
    textLines.push(form.message);

    const sendResult = await emailService.sendEmail({
      toEmail: getContactToEmail(),
      subject: internalSubject,
      html,
      text: textLines.join('\n'),
    });

    if (!sendResult || !sendResult.ok) {
      const isProd = process.env.NODE_ENV === 'production';
      const message = isProd
        ? t(req.lang, 'contact.msgSendFailed')
        : "Votre message n'a pas pu être envoyé (email pas configuré). Configurez MAILERSEND_API_KEY et MAIL_FROM_EMAIL dans Render.";

      return res.status(503).render('contact/index', {
        title,
        metaDescription,
        canonicalUrl,
        ...hreflang,
        ogTitle: title,
        ogDescription: metaDescription,
        ogUrl: canonicalUrl,
        ogType: 'website',
        jsonLd: buildContactJsonLd({ baseUrl, mode }),
        dbConnected,
        mode,
        errorMessage: message,
        successMessage: null,
        form,
      });
    }

    try {
      const enAnglais = req.lang === 'en';
      const ackSubject = enAnglais ? `We've received your message - ${brand.NAME}` : `Nous avons bien reçu votre message - ${brand.NAME}`;
      const ackHtml = enAnglais ? `
        <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111827;">
          <p style="margin:0 0 8px 0;"><strong>Hello${firstName ? ` ${escapeHtml(firstName)}` : ''},</strong></p>
          <p style="margin:0 0 12px 0;">Thank you for your message. Our team usually replies within 24 working hours.</p>
          <p style="margin:0 0 12px 0;">If your request is urgent, you can also call us on <strong>${brand.PHONE}</strong> (France, Monday to Friday, 8am–6pm CET).</p>
          <p style="margin:0;">${brand.NAME}</p>
        </div>
      `.trim() : `
        <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111827;">
          <p style="margin:0 0 8px 0;"><strong>Bonjour${firstName ? ` ${escapeHtml(firstName)}` : ''},</strong></p>
          <p style="margin:0 0 12px 0;">Merci pour votre message. Notre équipe vous répond généralement sous 24h ouvrées.</p>
          <p style="margin:0 0 12px 0;">Si votre demande est urgente, vous pouvez aussi appeler le <strong>${brand.PHONE}</strong>.</p>
          <p style="margin:0;">${brand.NAME}</p>
        </div>
      `.trim();
      /* L'accusé suit la langue de la page d'où part le formulaire
         (/contact ou /de/contact). L'e-mail INTERNE reste en français. */
      await emailService.sendEmail({ toEmail: email, subject: ackSubject, html: ackHtml, text: enAnglais ? `Thank you for your message. We'll get back to you shortly. ${brand.NAME}.` : `Merci pour votre message. Nous vous répondons rapidement. ${brand.NAME}.`, lang: req.lang === 'de' ? 'de' : (enAnglais ? 'en' : 'fr') });
    } catch (err) {}

    if (req.session && typeof req.session === 'object') {
    }

    /* Visitor timeline : soumission formulaire contact / devis */
    rememberEmail(req, email);
    trackEvent(req, mode === 'devis' ? 'quote_request' : 'contact_submit', {
      meta: { mode, hasMessage: true },
    });

    /* Re-stampe l'anti double-envoi (cookie, plus session : la page contact est
       liée depuis tout le site, elle créait une session par visiteur). */
    formTimestamp.poser(res);

    /* Lead capture (non-bloquant) : persiste le contact pour relance ultérieure */
    captureContactLead({
      req,
      mode,
      email,
      firstName,
      lastName,
      phone,
      message: form.message,
      productHints: {
        VIN: form.vin,
        Immat: form.plate,
        Vehicule: form.vehicle,
        Reference: form.partRef,
      },
    }).catch(() => { /* non-bloquant */ });

    return res.render('contact/index', {
      title,
      metaDescription,
      canonicalUrl,
      ...hreflang,
      ogTitle: title,
      ogDescription: metaDescription,
      ogUrl: canonicalUrl,
      ogType: 'website',
      jsonLd: buildContactJsonLd({ baseUrl, mode }),
      dbConnected,
      mode,
      errorMessage: null,
      successMessage: t(req.lang, 'contact.msgSent'),
      form: buildInitialForm({ req: { query: {} }, mode }),
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getContactPage,
  postContact,
};
