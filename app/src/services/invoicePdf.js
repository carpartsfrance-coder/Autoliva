function formatEuro(totalCents) {
  const n = Number(totalCents);
  if (!Number.isFinite(n)) return '—';
  return `${(n / 100).toFixed(2).replace('.', ',')} €`;
}

const fs = require('fs');
const path = require('path');
const invoiceSettings = require('./invoiceSettings');
const mediaStorage = require('./mediaStorage');
const { estFormatTvaUe } = require('./viesValidator');

/* Le champ « numéro d'entreprise » de l'inscription accepte un SIRET (France)
   comme une USt-IdNr. (Allemagne, formulaire « SIRET oder USt-IdNr. »). On
   imprime l'intitulé qui correspond à ce qui a été saisi, plutôt que « SIRET :
   DE123456789 ». */
function intituleNumeroEntreprise(valeur) {
  return estFormatTvaUe(valeur) ? 'N° TVA' : 'SIRET';
}

function formatDateFR(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function safeText(value) {
  return typeof value === 'string' ? value.trim() : value ? String(value) : '';
}

function getTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : value ? String(value).trim() : '';
}

function resolvePublicFilePath(publicPath) {
  const raw = getTrimmedString(publicPath);
  if (!raw) return '';
  if (!raw.startsWith('/')) return '';

  const rel = raw.replace(/^\//, '');
  const resolved = path.join(__dirname, '..', '..', 'public', rel);
  return resolved;
}

async function loadLogoBufferFromUrl(logoUrl) {
  const raw = getTrimmedString(logoUrl);
  if (!raw) return null;

  const mediaId = mediaStorage.extractMediaIdFromUrl(raw);
  if (!mediaId) return null;

  return new Promise((resolve, reject) => {
    const chunks = [];
    const stream = mediaStorage.openDownloadStream(mediaId);
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function deriveSirenFromSiret(siret) {
  const raw = getTrimmedString(siret);
  if (!raw) return '';
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length < 9) return '';
  return digits.slice(0, 9);
}

function computeTotals(order) {
  const shippingCostCents = order && Number.isFinite(order.shippingCostCents) ? order.shippingCostCents : 0;
  const itemsSubtotalCents = order && Number.isFinite(order.itemsSubtotalCents)
    ? order.itemsSubtotalCents
    : Array.isArray(order && order.items)
      ? order.items.reduce((sum, it) => sum + (Number.isFinite(it && it.lineTotalCents) ? it.lineTotalCents : 0), 0)
      : 0;

  const clientDiscountCents = order && Number.isFinite(order.clientDiscountCents) ? order.clientDiscountCents : 0;
  const promoDiscountCents = order && Number.isFinite(order.promoDiscountCents) ? order.promoDiscountCents : 0;
  const itemsTotalAfterDiscountCents = order && Number.isFinite(order.itemsTotalAfterDiscountCents)
    ? order.itemsTotalAfterDiscountCents
    : Math.max(0, itemsSubtotalCents - clientDiscountCents - promoDiscountCents);

  const totalCents = order && Number.isFinite(order.totalCents)
    ? order.totalCents
    : itemsTotalAfterDiscountCents + shippingCostCents;

  // Consigne encaissée = caution remboursable → HORS base TVA (pas du CA taxable).
  const consigneChargedCents = order && order.consigne && Number.isFinite(order.consigne.chargedTotalCents)
    ? order.consigne.chargedTotalCents
    : 0;
  const taxableCents = Math.max(0, totalCents - consigneChargedCents);

  /* Trois régimes possibles, et ils s'excluent :
   *
   * 1. AUTOLIQUIDATION B2B UE — le total est DÉJÀ HT, la TVA est due par le
   *    preneur (art. 283-1 CGI).
   * 2. MARGE (art. 297 A) — la TVA porte sur (PV − PA) et NE DOIT PAS
   *    apparaître sur la facture : l'article 297 E l'interdit explicitement,
   *    parce que l'afficher permettrait à l'acheteur de la déduire alors
   *    qu'elle n'est pas déductible. On ne décompose donc RIEN.
   * 3. NORMAL — le prix TTC contient 20 % de TVA, on décompose.
   *
   * L'autoliquidation prime : une livraison intracommunautaire exonérée ne
   * peut pas être simultanément soumise à la marge.
   */
  /* Export Grande-Bretagne : même facture HT que l'autoliquidation (aucune TVA
     française), avec sa propre mention (art. 262 I CGI) et sans n° de TVA. */
  const exportHt = !!(order && order.vat && order.vat.export);
  const reverseCharge = !!(order && order.vat && (order.vat.reverseCharge || order.vat.export));
  const margin = !reverseCharge && String((order && order.vatScheme) || 'normal') === 'margin';

  let htCents;
  let vatCents;
  if (reverseCharge) {
    htCents = taxableCents;
    vatCents = 0;
  } else if (margin) {
    /* Volontairement nuls : rien ne doit être imprimé. La TVA due existe bien
       — elle se calcule sur la marge — mais elle reste une affaire entre le
       vendeur et l'administration, jamais une mention client. */
    htCents = 0;
    vatCents = 0;
  } else {
    htCents = Math.round(taxableCents / 1.2);
    vatCents = taxableCents - htCents;
  }

  return {
    itemsSubtotalCents,
    itemsTotalAfterDiscountCents,
    shippingCostCents,
    clientDiscountCents,
    promoDiscountCents,
    consigneChargedCents,
    totalCents,
    htCents,
    vatCents,
    reverseCharge,
    exportHt,
    margin,
    vatLegalMention: reverseCharge ? ((order.vat && order.vat.legalMention) || '') : '',
    vatNumberEu: reverseCharge && !exportHt ? ((order.vat && order.vat.vatNumber) || '') : '',
  };
}

async function buildOrderInvoicePdfBuffer({ order, user } = {}) {
  let PDFDocument;
  try {
    PDFDocument = require('pdfkit');
  } catch (err) {
    return null;
  }

  if (!order) return null;

  const totals = computeTotals(order);
  const settings = await invoiceSettings.getInvoiceSettingsMergedWithFallback();

  const orderNumber = safeText(order.number);
  const invoiceNumber = order && order.invoice && typeof order.invoice.number === 'string' ? order.invoice.number.trim() : '';

  const createdAt = order.createdAt ? new Date(order.createdAt) : null;
  const issuedAt = order && order.invoice && order.invoice.issuedAt ? new Date(order.invoice.issuedAt) : null;
  const validCreatedAt = createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt : null;
  const validIssuedAt = issuedAt && !Number.isNaN(issuedAt.getTime()) ? issuedAt : null;
  const invoiceDate = validCreatedAt || validIssuedAt;

  const customerName = safeText(user && user.firstName ? `${user.firstName}` : '') + (user && user.lastName ? ` ${safeText(user.lastName)}` : '');
  const customerEmail = safeText(user && user.email);
  const customerCompanyName = safeText(user && user.companyName);
  const customerSiret = safeText(user && user.siret);
  const isPro = getTrimmedString(user && user.accountType).toLowerCase() === 'pro';

  const shipping = order.shippingAddress || null;
  const billing = order.billingAddress || null;

  let logoBuffer = null;
  try {
    logoBuffer = await loadLogoBufferFromUrl(settings && settings.logoUrl ? settings.logoUrl : '');
  } catch (err) {
    logoBuffer = null;
  }

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageW = doc.page.width;
      const left = doc.page.margins.left;
      const right = pageW - doc.page.margins.right;

      const logoPath = !logoBuffer
        ? resolvePublicFilePath(settings && settings.logoUrl ? settings.logoUrl : '')
        : '';

      const hasLogo = (() => {
        if (logoBuffer && Buffer.isBuffer(logoBuffer) && logoBuffer.length) return true;
        if (!logoPath) return false;
        try {
          return fs.existsSync(logoPath);
        } catch (e) {
          return false;
        }
      })();

      const headerTopY = doc.y;
      if (hasLogo) {
        try {
          doc.image(logoBuffer || logoPath, left, headerTopY, { width: 140 });
        } catch (e) {
          // ignore
        }
      } else {
        doc.fontSize(18).font('Helvetica-Bold').text('CarPartsFrance', left, headerTopY);
      }

      const invoiceTitle = invoiceNumber ? `FACTURE ${invoiceNumber}` : (orderNumber ? `FACTURE ${orderNumber}` : 'FACTURE');
      const headerRightX = left + 220;
      doc.fontSize(16).font('Helvetica-Bold').fillColor('#111827').text(invoiceTitle, headerRightX, headerTopY, {
        width: right - headerRightX,
        align: 'right',
      });

      doc.fontSize(10).font('Helvetica').fillColor('#374151');
      doc.text(`Date : ${formatDateFR(invoiceDate)}`, headerRightX, headerTopY + 22, {
        width: right - headerRightX,
        align: 'right',
      });
      if (orderNumber) {
        doc.text(`Commande : ${orderNumber}`, headerRightX, headerTopY + 36, {
          width: right - headerRightX,
          align: 'right',
        });
      }

      doc.moveDown(2.2);

      const legalBlockX = left;
      const legalBlockY = doc.y;
      doc.fontSize(10).font('Helvetica-Bold').fillColor('#111827').text(settings.legalName, legalBlockX, legalBlockY);
      doc.font('Helvetica').fillColor('#374151');
      doc.text(settings.address, { width: (right - left) * 0.62 });
      const siren = deriveSirenFromSiret(settings.siret);
      doc.text(`${settings.legalForm} • SIREN : ${siren || '—'} • SIRET : ${settings.siret}`, { width: (right - left) * 0.62 });
      doc.text(`TVA : ${settings.vat} • APE : ${settings.ape}`, { width: (right - left) * 0.62 });
      if (settings.capital) doc.text(`Capital social : ${settings.capital}`, { width: (right - left) * 0.62 });
      if (settings.rcs) doc.text(`RCS : ${settings.rcs}`, { width: (right - left) * 0.62 });
      if (settings.website) doc.text(settings.website, { width: (right - left) * 0.62 });

      doc.moveDown(1);

      doc.moveTo(left, doc.y).lineTo(right, doc.y).lineWidth(1).strokeColor('#e5e7eb').stroke();
      doc.moveDown(1);

      doc.moveDown(1);

      doc.fontSize(11).font('Helvetica-Bold').text('Client');
      doc.font('Helvetica').text(customerName || '—');
      if (isPro && customerCompanyName) doc.text(customerCompanyName);
      if (isPro && customerSiret) doc.text(`${intituleNumeroEntreprise(customerSiret)} : ${customerSiret}`);
      if (customerEmail) doc.text(customerEmail);

      doc.moveDown(0.8);

      const startY = doc.y;
      const colGap = 18;
      const colWidth = (doc.page.width - doc.page.margins.left - doc.page.margins.right - colGap) / 2;

      doc.fontSize(11).font('Helvetica-Bold').text('Adresse de livraison', doc.page.margins.left, startY, { width: colWidth });
      doc.font('Helvetica');
      const shippingLines = shipping
        ? [shipping.fullName, shipping.line1, shipping.line2, `${shipping.postalCode || ''} ${shipping.city || ''}`.trim(), shipping.country, shipping.phone ? `Tél : ${shipping.phone}` : '']
            .filter((v) => safeText(v))
        : ['—'];
      doc.text(shippingLines.join('\n'), doc.page.margins.left, startY + 14, { width: colWidth });

      const rightX = doc.page.margins.left + colWidth + colGap;
      doc.fontSize(11).font('Helvetica-Bold').text('Adresse de facturation', rightX, startY, { width: colWidth });
      doc.font('Helvetica');
      const billingLines = billing
        ? [billing.fullName, billing.line1, billing.line2, `${billing.postalCode || ''} ${billing.city || ''}`.trim(), billing.country, billing.phone ? `Tél : ${billing.phone}` : '']
            .filter((v) => safeText(v))
        : ['—'];
      doc.text(billingLines.join('\n'), rightX, startY + 14, { width: colWidth });

      doc.y = Math.max(doc.y, startY + 90);
      doc.moveDown(1);

      doc.fontSize(11).font('Helvetica-Bold').text('Articles');
      doc.moveDown(0.6);

      const items = Array.isArray(order.items) ? order.items : [];
      const leftX = doc.page.margins.left;
      const tableW = doc.page.width - doc.page.margins.left - doc.page.margins.right;

      const colQty = 50;
      const colPU = 90;
      const colTotal = 90;
      const colName = tableW - colQty - colPU - colTotal;

      const headerY = doc.y;
      doc.fontSize(10).font('Helvetica-Bold');
      doc.text('Produit', leftX, headerY, { width: colName });
      doc.text('Qté', leftX + colName, headerY, { width: colQty, align: 'right' });
      /* « TTC » n'a de sens qu'au régime normal. En autoliquidation les lignes
         sont HT (la TVA est due par le preneur) et sous le régime de la marge
         la décomposition n'existe pas : dans les deux cas la mention serait
         fausse — et sur une facture, une mention de TVA fausse se paie. */
      const suffixePrix = totals.reverseCharge ? ' HT' : (totals.margin ? '' : ' TTC');
      doc.text('PU' + suffixePrix, leftX + colName + colQty, headerY, { width: colPU, align: 'right' });
      doc.text('Total' + suffixePrix, leftX + colName + colQty + colPU, headerY, { width: colTotal, align: 'right' });
      doc.moveDown(0.4);
      doc.font('Helvetica');

      for (const it of items) {
        const name = safeText(it && it.name) || 'Article';
        const qty = Number.isFinite(it && it.quantity) ? it.quantity : 1;
        const unit = Number.isFinite(it && it.unitPriceCents) ? formatEuro(it.unitPriceCents) : '—';
        const line = Number.isFinite(it && it.lineTotalCents) ? formatEuro(it.lineTotalCents) : '—';

        const y = doc.y;
        doc.fontSize(10).text(name, leftX, y, { width: colName });
        const afterNameY = doc.y;
        doc.text(String(qty), leftX + colName, y, { width: colQty, align: 'right' });
        doc.text(unit, leftX + colName + colQty, y, { width: colPU, align: 'right' });
        doc.text(line, leftX + colName + colQty + colPU, y, { width: colTotal, align: 'right' });
        doc.y = Math.max(doc.y, afterNameY);
        doc.moveDown(0.3);
      }

      {
        const isFreeShipping = totals.shippingCostCents === 0;
        const shippingLabel = isFreeShipping ? 'Frais de transport (offerts)' : 'Frais de transport';
        const shippingText = formatEuro(totals.shippingCostCents);
        const y = doc.y;
        doc.fontSize(10).font('Helvetica-Bold').text(shippingLabel, leftX, y, { width: colName });
        doc.font('Helvetica');
        doc.text('1', leftX + colName, y, { width: colQty, align: 'right' });
        doc.text(shippingText, leftX + colName + colQty, y, { width: colPU, align: 'right' });
        doc.text(shippingText, leftX + colName + colQty + colPU, y, { width: colTotal, align: 'right' });
        doc.moveDown(0.3);
      }

      doc.moveDown(1);

      doc.fontSize(11).font('Helvetica-Bold').text('Récapitulatif');
      doc.moveDown(0.5);
      doc.fontSize(10).font('Helvetica');

      const summaryLines = [];
      summaryLines.push({ label: 'Sous-total articles', value: formatEuro(totals.itemsSubtotalCents) });
      if (totals.clientDiscountCents > 0) summaryLines.push({ label: 'Remise compte', value: `- ${formatEuro(totals.clientDiscountCents)}` });
      if (totals.promoDiscountCents > 0) summaryLines.push({ label: 'Code promo', value: `- ${formatEuro(totals.promoDiscountCents)}` });
      if (totals.shippingCostCents > 0) summaryLines.push({ label: 'Frais de transport', value: formatEuro(totals.shippingCostCents) });
      if (totals.shippingCostCents === 0) summaryLines.push({ label: 'Frais de transport (offerts)', value: formatEuro(0) });
      if (totals.consigneChargedCents > 0) summaryLines.push({ label: 'Consigne (caution remboursable, hors TVA)', value: formatEuro(totals.consigneChargedCents) });

      if (totals.reverseCharge) {
        summaryLines.push({ label: 'Total HT (hors consigne)', value: formatEuro(totals.htCents) });
        summaryLines.push({ label: totals.exportHt ? 'TVA — exonérée (exportation)' : 'TVA — autoliquidation par le preneur', value: formatEuro(0) });
        summaryLines.push({ label: 'Net à payer', value: formatEuro(totals.totalCents) });
      } else if (totals.margin) {
        /* Ni ligne « HT », ni ligne « TVA » : l'article 297 E du CGI interdit
           de faire apparaître la taxe sur une facture soumise au régime de la
           marge. Un simple total, et la mention légale ci-dessous. */
        summaryLines.push({ label: 'Total à payer', value: formatEuro(totals.totalCents) });
      } else {
        summaryLines.push({ label: 'Total TTC', value: formatEuro(totals.totalCents) });
        summaryLines.push({ label: 'Total HT (hors consigne)', value: formatEuro(totals.htCents) });
        summaryLines.push({ label: 'TVA (20%)', value: formatEuro(totals.vatCents) });
      }

      const labelW = 250;
      const valueW = 150;
      for (const line of summaryLines) {
        const y = doc.y;
        doc.text(line.label, leftX, y, { width: labelW });
        doc.text(line.value, leftX + tableW - valueW, y, { width: valueW, align: 'right' });
        doc.moveDown(0.2);
      }

      /* La boucle ci-dessus laisse le curseur dans la colonne des montants
         (largeur 150). Toute mention écrite ensuite sans position explicite
         s'y replierait sur quatre lignes. D'où `leftX` et la pleine largeur. */
      const mention = (txt) => doc.text(txt, leftX, doc.y, { width: tableW });

      // Autoliquidation : mention légale + n° TVA de l'acquéreur (obligatoire).
      if (totals.reverseCharge) {
        doc.moveDown(0.5);
        doc.fontSize(9).fillColor('#111827');
        if (totals.vatNumberEu) mention(`N° TVA intracommunautaire de l'acquéreur : ${totals.vatNumberEu}`);
        if (totals.vatLegalMention) { doc.fillColor('#6b7280'); mention(totals.vatLegalMention); }
      }

      /* Marge : la mention n'est pas décorative, elle est OBLIGATOIRE. Sans
         elle, une facture sans TVA apparente ressemble à un oubli ; avec elle,
         elle justifie l'absence de taxe déductible pour l'acheteur.
         (art. 297 E du CGI, art. 226-14 de la directive 2006/112/CE) */
      if (totals.margin) {
        doc.moveDown(0.5);
        doc.fontSize(9).fillColor('#111827');
        mention('Régime particulier — Biens d\'occasion. TVA non récupérable par l\'acquéreur.');
        doc.fillColor('#6b7280');
        mention('Article 297 E du CGI — la taxe sur la valeur ajoutée n\'est pas mentionnée séparément.');
      }

      doc.moveDown(1);
      doc.fontSize(9).fillColor('#6b7280');
      doc.text(settings.paymentTermsText);
      doc.text(settings.latePenaltyText);
      if (isPro) {
        doc.text(settings.proRecoveryFeeText);
      }
      doc.moveDown(0.4);
      doc.text('Merci pour votre commande.');

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  buildOrderInvoicePdfBuffer,
  computeTotals,
  intituleNumeroEntreprise,
};
