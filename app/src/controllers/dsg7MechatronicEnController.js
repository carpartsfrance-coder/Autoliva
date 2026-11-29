'use strict';

/**
 * Landing ANGLAISE « DSG7 DQ200 mechatronic » (test Pays-Bas + Belgique, nov. 2026).
 *
 *   GET  /en/dsg7-mechatronic        → page de vente en anglais
 *   POST /en/dsg7-mechatronic/quote  → formulaire de devis (sync, sans JS)
 *
 * Pourquoi une page à part, en anglais : aux Pays-Bas on cherche surtout en
 * anglais (« dsg7 mechatronic », « dq200 mechatronic », Keyword Planner nov. 2026).
 * Le reste du site n'existe pas en anglais (/en/* redirige vers le FR, voir
 * app.js) : cette page est donc AUTONOME — en-tête et pied de page à elle, sans
 * menu français, et le client ne passe PAS par le panier (qui est en français).
 * Il demande un devis ; l'équipe répond EN ANGLAIS avec un lien de paiement.
 *
 * Décisions de Killian (29/11/2026) :
 *  - mécatronique pré-programmée au VIN (pas de clonage côté client) ;
 *  - livraison OFFERTE vers les Pays-Bas et la Belgique ;
 *  - réponses par e-mail et sur son WhatsApp ;
 *  - Pays-Bas + Belgique seulement pour ce test (pas le Royaume-Uni : douane).
 *
 * Le lead arrive dans /admin/activite-panier avec captureSource = 'landing_dsg7_en'
 * (badge « DSG7 anglais »). Pas de SMS automatique : le modèle SMS est en français.
 */

const formTimestamp = require('../services/formTimestamp');
const mongoose = require('mongoose');
const crypto = require('crypto');

const emailService = require('../services/emailService');
const { normalizePhoneFR } = require('../services/smsService');
const { captureContactLead } = require('../services/leadCapture');
const { track: trackEvent, rememberEmail } = require('../services/eventTracker');
const { getPublicBaseUrlFromReq } = require('../services/productPublic');
const brand = require('../config/brand');

const LANDING_PATH = '/en/dsg7-mechatronic';
const FORM_ACTION = '/en/dsg7-mechatronic/quote';
const CAPTURE_SOURCE = 'landing_dsg7_en';

/* Fiche produit FR de référence (prix, consigne, contenu du pack). */
const OFFER = {
  priceTtc: 1290,       // € TTC, comme la fiche FR
  priceHt: 1075,        // € HT — garages UE avec n° de TVA (autoliquidation)
  deposit: 99,          // € consigne, remboursée au retour de l'ancienne pièce
  depositReturnDays: 30,
  deliveryDays: '5–7',  // jours ouvrés, programmation au VIN comprise
  warrantyYears: 2,
};

/* WhatsApp de Killian (donné aux clients pour régler les problèmes plus vite). */
const WHATSAPP_INTL = '33756875025';
const WHATSAPP_DISPLAY = '+33 7 56 87 50 25';

const COUNTRIES = {
  nl: 'Netherlands',
  be: 'Belgium',
  other: 'Other EU country',
};

const CUSTOMER_TYPES = {
  private: 'Private customer',
  garage: 'Garage / business',
};

/* Photos réelles de la fiche FR (même pièce). */
const IMAGES = {
  pack: '/media/6a34436b0497e5a9b7e5188f',
  top: '/media/6a0d68496006b3460437caf9',
  side: '/media/6a0d684a6006b3460437cb0a',
  back: '/media/6a0d684a6006b3460437cb02',
};

/* ─── Helpers ─────────────────────────────────────────────────────────── */

function trim(value) {
  return typeof value === 'string' ? value.trim() : value ? String(value).trim() : '';
}

function normalizeEmail(value) {
  const v = trim(value).toLowerCase();
  if (!v) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return '';
  return v;
}

/** VIN (17 car.), immatriculation ou référence de la pièce. */
function normalizeVin(value) {
  return trim(value).toUpperCase().replace(/[\s.-]+/g, '').slice(0, 32);
}

/**
 * Téléphone international au format E.164 quand c'est possible.
 * Numéro local néerlandais (06…) ou belge (04…) : on ajoute l'indicatif du pays
 * choisi. Numéro français : règle FR habituelle. Sinon on garde « + et chiffres ».
 */
function normalizePhoneIntl(value, country) {
  const raw = trim(value).replace(/[^\d+]/g, '');
  if (!raw) return '';
  if (raw.startsWith('+')) return '+' + raw.slice(1).replace(/\+/g, '').slice(0, 15);
  if (raw.startsWith('00')) return '+' + raw.slice(2).slice(0, 15);
  if (country === 'nl' && /^0[1-9]\d{8}$/.test(raw)) return '+31' + raw.slice(1);
  if (country === 'be' && /^0[1-9]\d{7,8}$/.test(raw)) return '+32' + raw.slice(1);
  const fr = normalizePhoneFR(raw);
  if (fr) return fr;
  return raw.length >= 8 ? raw.slice(0, 16) : '';
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function getClientIp(req) {
  const xfwd = req && req.headers ? req.headers['x-forwarded-for'] : null;
  const fromHeader = Array.isArray(xfwd)
    ? xfwd[0]
    : typeof xfwd === 'string' ? xfwd.split(',')[0] : '';
  return trim(fromHeader) || (req && req.ip ? String(req.ip) : 'unknown');
}

// Anti-spam léger : 8 demandes max / 10 min par IP (en mémoire).
const RATE_BUCKETS = new Map();
function isRateLimited(req) {
  const now = Date.now();
  const ip = getClientIp(req);
  const entry = RATE_BUCKETS.get(ip);
  if (!entry || now >= entry.resetAt) {
    RATE_BUCKETS.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return false;
  }
  entry.count += 1;
  return entry.count > 8;
}

function getInternalToEmail() {
  const fromEnv = trim(process.env.LEAD_FORM_TO_EMAIL || process.env.CONTACT_FORM_TO_EMAIL);
  return fromEnv || brand.EMAIL_CONTACT;
}

function generateQuoteRef() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `AUT-${now.getFullYear()}-${month}-${suffix}`;
}

/* FAQ : affichée sur la page ET envoyée en JSON-LD (FAQPage).
 * Textes de la page rédigée avec ChatGPT (29/11/2026), faits validés par Killian.
 * Un « \n\n » sépare deux paragraphes. */
const FAQ = [
  {
    q: 'Is this mechatronic compatible with my vehicle?',
    a: 'This product is intended for Volkswagen Group vehicles equipped with the 7-speed DQ200 transmission, including the 0AM and 0CW families.\n\nThese transmissions are used in various Volkswagen, Audi, SEAT and Škoda models. Compatibility depends on the exact vehicle and mechatronic reference. Send us your VIN and we will confirm the correct reference in writing before payment.',
  },
  {
    q: 'Is this the complete mechatronic or just the TCU?',
    a: 'This is the complete remanufactured mechatronic assembly, including the hydraulic valve body and the electronic transmission control unit (TCU). One litre of hydraulic oil and the T10407 removal tool are also included.',
  },
  {
    q: 'Is the mechatronic new or remanufactured?',
    a: 'The unit is remanufactured by our ISO 9001-certified partner workshop. Wear components in the valve body are replaced. We then carry out vehicle-specific programming and functional bench testing at Autoliva.',
  },
  {
    q: 'Do I need to send you my old TCU for programming?',
    a: 'No. We programme the replacement mechatronic using your VIN. You do not need to send us your old TCU or mechatronic before receiving the replacement.',
  },
  {
    q: 'Does my garage need to code or adapt the replacement?',
    a: 'No cloning or additional coding is required. However, after professional installation, your garage must perform the basic settings using suitable diagnostic equipment such as VCDS or ODIS.',
  },
  {
    q: 'How do you test the mechatronic?',
    a: 'We carry out a functional bench test by activating each solenoid individually and checking that it responds. Each unit is identified by its engraved serial number, visible in its test video.',
    link: { href: '#testing', text: 'Watch our bench test.' },
  },
  {
    q: 'How quickly will I receive my mechatronic?',
    a: `Delivery to the Netherlands and Belgium takes ${OFFER.deliveryDays} working days after payment. Delivery is included in the product price.`,
  },
  {
    q: `Why is there a €${OFFER.deposit} core deposit?`,
    a: `The mechatronic is supplied on an exchange basis. The €${OFFER.deposit} deposit is refunded when your old unit is returned and inspected.\n\nYou receive the replacement first and have ${OFFER.depositReturnDays} days to return your old mechatronic. We provide a prepaid return label, so return shipping is free.`,
  },
  {
    q: 'When will my deposit be refunded?',
    a: `Your €${OFFER.deposit} deposit is refunded within 48–72 hours after we receive and inspect your old mechatronic.`,
  },
  {
    q: `What does the ${OFFER.warrantyYears}-year warranty cover?`,
    a: 'For faults covered by our commercial warranty, we replace the mechatronic and cover the cost of transport in both directions.\n\nGarage labour, removal and installation costs are not included in this commercial warranty. Your statutory rights are unaffected.',
  },
  {
    q: 'Will replacing the mechatronic fix my DSG fault?',
    a: "A DSG transmission fault is not necessarily caused by the mechatronic. Other transmission components can also be responsible.\n\nWe recommend having your vehicle professionally diagnosed before ordering. Our VIN check confirms product compatibility; it does not establish the cause of your vehicle's fault.",
  },
  {
    q: 'Can my garage order directly from Autoliva?',
    a: `Yes. Our workshop price is €${OFFER.priceHt.toLocaleString('en-GB')} excluding VAT, plus the refundable €${OFFER.deposit} core deposit.\n\nEligible EU VAT-registered garages can benefit from intra-EU invoicing, subject to VAT number verification. Select Garage / workshop when requesting your quote.`,
  },
  {
    q: 'Can I pay using iDEAL or Bancontact?',
    a: 'Yes. We accept iDEAL, Bancontact and card payments through Mollie, as well as SEPA bank transfers. Your payment details are provided after we have confirmed your quote and vehicle compatibility.',
  },
];

function buildJsonLd({ baseUrl }) {
  const safeBase = trim(baseUrl).replace(/\/$/, '');
  const url = safeBase ? `${safeBase}${LANDING_PATH}` : LANDING_PATH;
  const img = (p) => (safeBase ? `${safeBase}${p}` : p);
  return JSON.stringify([
    {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: 'Reconditioned DSG7 DQ200 (0AM / 0CW) mechatronic unit, pre-programmed to your VIN',
      image: [img(IMAGES.pack), img(IMAGES.top), img(IMAGES.side)],
      description:
        'Reconditioned DSG7 DQ200 mechatronic unit (0AM / 0CW) for VW, Audi, SEAT and Škoda, programmed to your VIN before shipping. 2-year warranty, free delivery to the Netherlands and Belgium.',
      brand: { '@type': 'Brand', name: brand.NAME },
      mpn: '0AM325025',
      offers: {
        '@type': 'Offer',
        url,
        price: String(OFFER.priceTtc),
        priceCurrency: 'EUR',
        availability: 'https://schema.org/InStock',
        itemCondition: 'https://schema.org/RefurbishedCondition',
        seller: { '@type': 'Organization', name: brand.NAME },
      },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: FAQ.map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a.replace(/\n\n/g, ' ') },
      })),
    },
  ]);
}

function buildInitialForm(req) {
  const q = (req && req.query && typeof req.query === 'object') ? req.query : {};
  const country = trim(q.country).toLowerCase();
  return {
    vin: normalizeVin(q.vin),
    country: COUNTRIES[country] ? country : '',
    customerType: 'private',
    vatNumber: '',
    carModel: '',
    email: '',
    phone: '',
    fullName: '',
    website: '', // honeypot
  };
}

async function renderPage(res, req, opts) {
  const baseUrl = getPublicBaseUrlFromReq(req);
  const canonicalUrl = baseUrl ? `${baseUrl}${LANDING_PATH}` : LANDING_PATH;
  const title = 'DSG7 DQ200 Mechatronic 0AM / 0CW – VIN Programmed | Autoliva';
  const metaDescription =
    'Remanufactured DSG7 DQ200 mechatronic for Volkswagen, Audi, SEAT and Škoda. VIN programming, individual bench testing, 2-year warranty and free delivery to the Netherlands and Belgium. €1,290 incl. VAT.';

  return res.status(opts.statusCode || 200).render('landing-en/dsg7-mechatronic', {
    lang: 'en',
    title,
    metaDescription,
    canonicalUrl,
    // Page anglaise autonome : aucune version FR/DE équivalente → pas de hreflang.
    hreflangTags: [],
    ogTitle: title,
    ogDescription: metaDescription,
    ogUrl: canonicalUrl,
    ogType: 'product',
    ogImage: baseUrl ? `${baseUrl}${IMAGES.pack}` : IMAGES.pack,
    jsonLd: buildJsonLd({ baseUrl }),
    offer: OFFER,
    faq: FAQ,
    images: IMAGES,
    countries: COUNTRIES,
    customerTypes: CUSTOMER_TYPES,
    whatsapp: { intl: WHATSAPP_INTL, display: WHATSAPP_DISPLAY },
    formAction: FORM_ACTION,
    form: opts.form,
    errorMessage: opts.errorMessage || null,
    successMessage: opts.successMessage || null,
    conversion: opts.conversion || null,
  });
}

/* E-mail d'accusé de réception, en anglais (tables inline, compatible clients mail). */
function buildAckEmailHtml({ firstName, quoteRef, vin, countryLabel }) {
  const publicSite = 'https://autoliva.com';
  const logoUrl = publicSite + '/images/logo-autoliva.png';
  const greeting = firstName ? `Hello ${escapeHtml(firstName)},` : 'Hello,';
  const waLink = `https://wa.me/${WHATSAPP_INTL}`;
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Your quote request — Autoliva</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1f2937;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">Request ${quoteRef} received. We reply in English within 24 working hours.</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#f4f5f7;padding:32px 12px;">
<tr><td align="center">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="max-width:600px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb;">
<tr><td style="padding:24px 32px;border-bottom:1px solid #f1f2f4;">
  <img src="${logoUrl}" alt="Autoliva" width="150" style="display:block;border:0;height:auto;width:150px;">
</td></tr>
<tr><td style="padding:32px 32px 8px;">
  <p style="margin:0 0 16px;font-size:15px;">${greeting}</p>
  <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">Thank you, we have received your request for a <strong>reconditioned DSG7 DQ200 mechatronic unit</strong>.</p>
  <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">A technician is checking your VIN now. Within <strong>24 working hours</strong>, you will receive by e-mail, in English:</p>
  <ul style="margin:0 0 16px;padding-left:20px;font-size:15px;line-height:1.7;">
    <li>the exact unit for your car,</li>
    <li>the price (free delivery to ${escapeHtml(countryLabel === 'Belgium' ? 'Belgium' : 'the Netherlands and Belgium')}),</li>
    <li>a secure payment link.</li>
  </ul>
  <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">You pay nothing until you accept the quote.</p>
</td></tr>
<tr><td style="padding:0 32px 8px;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#f8fafc;border-radius:10px;">
    <tr><td style="padding:16px 20px;font-size:13px;color:#475569;line-height:1.7;">
      Reference: <strong style="color:#111827;">${quoteRef}</strong><br>
      ${vin ? `VIN / registration: <strong style="color:#111827;">${escapeHtml(vin)}</strong>` : ''}
    </td></tr>
  </table>
</td></tr>
<tr><td style="padding:16px 32px 8px;">
  <p style="margin:0;font-size:15px;line-height:1.6;">A question in the meantime? Message us on WhatsApp: <a href="${waLink}" style="color:#E1001A;font-weight:600;">${WHATSAPP_DISPLAY}</a> (Monday to Friday, 9:00–18:00 CET).</p>
</td></tr>
<tr><td style="padding:24px 32px 8px;border-top:1px solid #f1f2f4;">
  <p style="margin:0;font-size:15px;line-height:1.6;">Kind regards,<br><strong>The Autoliva team</strong></p>
</td></tr>
<tr><td style="padding:16px 32px 28px;">
  <p style="margin:0;font-size:11px;color:#94a3b8;line-height:1.5;">Autoliva (Car Parts France) · Reconditioned gearbox parts · Rognac, France<br>
  <a href="mailto:${brand.EMAIL_CONTACT}" style="color:#94a3b8;">${brand.EMAIL_CONTACT}</a> · <a href="${publicSite}${LANDING_PATH}" style="color:#94a3b8;">autoliva.com</a></p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

/* ─── Handlers ────────────────────────────────────────────────────────── */

async function getLanding(req, res, next) {
  try {
    formTimestamp.poser(res);
    return await renderPage(res, req, { form: buildInitialForm(req) });
  } catch (err) {
    return next(err);
  }
}

async function postQuote(req, res, next) {
  try {
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const countryRaw = trim(body.country).toLowerCase();
    const country = COUNTRIES[countryRaw] ? countryRaw : 'nl';
    const customerTypeRaw = trim(body.customerType).toLowerCase();
    const customerType = CUSTOMER_TYPES[customerTypeRaw] ? customerTypeRaw : 'private';

    const form = {
      vin: normalizeVin(body.vin),
      country,
      customerType,
      vatNumber: trim(body.vatNumber).toUpperCase().replace(/\s+/g, '').slice(0, 20),
      carModel: trim(body.carModel).slice(0, 120),
      email: trim(body.email).slice(0, 160),
      phone: trim(body.phone).slice(0, 24),
      fullName: trim(body.fullName).slice(0, 120),
      website: trim(body.website), // honeypot
    };

    // Honeypot : faux succès silencieux (pas de conversion).
    if (form.website) {
      return await renderPage(res, req, {
        form: buildInitialForm({ query: {} }),
        successMessage: 'Thank you! Your request has been sent.',
      });
    }

    if (isRateLimited(req)) {
      return await renderPage(res, req, {
        form,
        statusCode: 429,
        errorMessage: 'Too many attempts. Please try again in a few minutes.',
      });
    }

    const sessionTs = formTimestamp.lire(req);
    if (sessionTs && Date.now() - sessionTs < 800) {
      return await renderPage(res, req, {
        form,
        statusCode: 400,
        errorMessage: 'Please wait a second, then send the form again.',
      });
    }

    const cleanEmail = normalizeEmail(form.email);
    const cleanPhone = normalizePhoneIntl(form.phone, country);

    if (!form.vin || form.vin.length < 5) {
      return await renderPage(res, req, {
        form,
        statusCode: 400,
        errorMessage: 'Please enter your VIN (chassis number) or your registration number.',
      });
    }
    if (!cleanEmail) {
      return await renderPage(res, req, {
        form,
        statusCode: 400,
        errorMessage: 'Please enter a valid e-mail address, so we can send you the quote.',
      });
    }

    const nameParts = form.fullName.split(/\s+/).filter(Boolean);
    const firstNameRaw = nameParts.shift() || '';
    const lastName = nameParts.join(' ');
    const firstName = (firstNameRaw && lastName) ? firstNameRaw : '';
    const displayName = form.fullName || cleanEmail;
    const quoteRef = generateQuoteRef();

    const countryLabel = COUNTRIES[country];
    const customerLabel = CUSTOMER_TYPES[customerType];
    const isGarage = customerType === 'garage';
    const freeDelivery = country === 'nl' || country === 'be';

    /* Résumé lisible par l'équipe (back-office + e-mail interne). */
    const summaryLines = [
      'PAGE ANGLAISE — RÉPONDRE EN ANGLAIS',
      'Pièce : mécatronique DSG7 DQ200 reconditionnée, pré-programmée au VIN',
      `Pays : ${countryLabel}${freeDelivery ? ' (livraison OFFERTE)' : ' (hors NL/BE : livraison à chiffrer)'}`,
      `Client : ${isGarage ? 'garage / pro' : 'particulier'}${form.vatNumber ? ` — n° TVA ${form.vatNumber}` : ''}`,
      isGarage && form.vatNumber ? `Prix pro annoncé : ${OFFER.priceHt} € HT (autoliquidation, vérifier le n° TVA sur VIES)` : `Prix annoncé : ${OFFER.priceTtc} € TTC`,
      `Consigne : ${OFFER.deposit} € (remboursée au retour sous ${OFFER.depositReturnDays} jours)`,
      form.carModel ? `Véhicule indiqué : ${form.carModel}` : '',
    ].filter(Boolean);
    const leadMessage = summaryLines.join('\n');

    // 1) E-mail interne (en français, pour l'équipe)
    const internalSubject = `[DSG7 ANGLAIS ${country.toUpperCase()}] ${quoteRef} — ${displayName} — ${form.vin}`.slice(0, 180);
    const internalHtml = `
      <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111827;">
        <p style="margin:0 0 12px;padding:10px 14px;background:#fef3c7;border:1px solid #f59e0b;border-radius:8px;font-weight:bold;">
          Client étranger (${escapeHtml(countryLabel)}) venu de la page anglaise : répondre EN ANGLAIS.
        </p>
        <h2 style="margin:0 0 8px 0;">Nouveau lead — Mécatronique DSG7 DQ200 (page anglaise)</h2>
        <p style="margin:0 0 12px 0;"><strong>N° de dossier :</strong> <code style="background:#f3f4f6;padding:2px 6px;border-radius:4px;">${escapeHtml(quoteRef)}</code></p>
        <p style="margin:0 0 12px 0;"><strong>Nom :</strong> ${escapeHtml(displayName)}</p>
        <p style="margin:0 0 12px 0;"><strong>Email :</strong> <a href="mailto:${escapeHtml(cleanEmail)}">${escapeHtml(cleanEmail)}</a></p>
        ${cleanPhone ? `<p style="margin:0 0 12px 0;"><strong>Téléphone / WhatsApp :</strong> <a href="tel:${escapeHtml(cleanPhone)}">${escapeHtml(cleanPhone)}</a></p>` : ''}
        <p style="margin:0 0 12px 0;"><strong>VIN / immat :</strong> ${escapeHtml(form.vin)}</p>
        <div style="font-size:14px;background:#f9fafb;border-radius:8px;padding:10px 14px;">${escapeHtml(leadMessage).replace(/\n/g, '<br/>')}</div>
        <p style="margin-top:16px;color:#6b7280;font-size:12px;">Dossier dans /admin/activite-panier (filtre : DSG7 page anglaise).</p>
      </div>`.trim();
    const internalText = [
      `Nouveau lead — Mécatronique DSG7 DQ200 (page anglaise)`,
      `N° de dossier: ${quoteRef}`,
      `Nom: ${displayName}`,
      `Email: ${cleanEmail}`,
      cleanPhone ? `Téléphone / WhatsApp: ${cleanPhone}` : '',
      `VIN / immat: ${form.vin}`,
      '',
      leadMessage,
    ].filter((l) => l !== null && l !== undefined).join('\n');

    try {
      await emailService.sendEmail({
        toEmail: getInternalToEmail(),
        subject: internalSubject,
        html: internalHtml,
        text: internalText,
        replyTo: cleanEmail,
      });
    } catch (err) {
      console.error('[dsg7-en] internal email failed:', err && err.message);
    }

    // 2) Accusé de réception client, en anglais (best-effort)
    try {
      await emailService.sendEmail({
        toEmail: cleanEmail,
        subject: `We received your request ${quoteRef} — Autoliva`,
        html: buildAckEmailHtml({ firstName, quoteRef, vin: form.vin, countryLabel }),
        text: [
          firstName ? `Hello ${firstName},` : 'Hello,',
          '',
          'Thank you, we have received your request for a reconditioned DSG7 DQ200 mechatronic unit.',
          'A technician is checking your VIN now. Within 24 working hours, you will receive by e-mail, in English: the exact unit for your car, the price and a secure payment link.',
          'You pay nothing until you accept the quote.',
          '',
          `Reference: ${quoteRef}`,
          `VIN / registration: ${form.vin}`,
          '',
          `A question in the meantime? WhatsApp: ${WHATSAPP_DISPLAY} (Monday to Friday, 9:00–18:00 CET).`,
          '',
          'Kind regards,',
          'The Autoliva team',
        ].join('\n'),
      });
    } catch (err) {
      console.error('[dsg7-en] ack email failed:', err && err.message);
    }

    // 3) Timeline visiteur + lead (AbandonedCart) — non bloquants
    rememberEmail(req, cleanEmail);
    trackEvent(req, 'quote_request', {
      meta: { mode: 'devis', source: CAPTURE_SOURCE, country, customerType, hasVin: form.vin.length === 17 },
      target: cleanEmail,
    });

    captureContactLead({
      req,
      mode: 'devis',
      email: cleanEmail,
      firstName,
      lastName,
      phone: cleanPhone,
      message: leadMessage,
      productHints: {
        Immat: form.vin,
        Reference: quoteRef,
        Vehicule: `Mécatronique DSG7 DQ200 — page anglaise (${countryLabel})`,
      },
    }).then((result) => {
      if (result && result.leadId && mongoose.connection.readyState === 1) {
        const AbandonedCart = require('../models/AbandonedCart');
        return AbandonedCart.updateOne(
          { _id: result.leadId },
          { $set: { captureSource: CAPTURE_SOURCE } },
        ).catch(() => {});
      }
      return null;
    }).catch(() => {});

    formTimestamp.poser(res);

    return await renderPage(res, req, {
      form: buildInitialForm({ query: {} }),
      successMessage: `Thank you${firstName ? ` ${firstName}` : ''}! Your request ${quoteRef} has been received. We will e-mail you the exact unit and price, in English, within 24 working hours.`,
      conversion: { ref: quoteRef, email: cleanEmail, phone: cleanPhone || '', value: 1 },
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getLanding,
  postQuote,
  buildAckEmailHtml,
  _internal: {
    LANDING_PATH, FORM_ACTION, CAPTURE_SOURCE, OFFER, FAQ, COUNTRIES, CUSTOMER_TYPES,
    normalizePhoneIntl, normalizeVin,
  },
};
