'use strict';

/**
 * Demandes de la landing /moteurs-reconditionnes (campagne Google Ads
 * « search_moteurs_reconditionnes », 01/12/2026).
 *
 * /moteurs et /moteurs-reconditionnes enregistrent la même source
 * (landing_moteurs). Les demandes de moteur reconditionné s'affichaient donc
 * « Moteur occasion » partout : liste des leads, fiche, connecteur, e-mail
 * d'alerte. Elles ont été prises pour des demandes d'occasion. L'étiquette suit
 * maintenant ce que le client a demandé (« Type demandé » = requested.vehicle).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const { toCardModel, getCaptureSourceLabel } = require('../../src/controllers/abandonedCartAdminController');
const { resumeLead } = require('../../src/mcp/util/leads');
const { resumeDemande } = require('../../src/services/leadResume');
const { _internal: { buildInternalNotification } } = require('../../src/controllers/moteurOccasionController');

const VUES = path.join(__dirname, '..', '..', 'src', 'views', 'admin', 'partials');
const MARDI_10H = new Date('2026-12-01T09:00:00Z');

function rendre(fichier, c) {
  return ejs.render(`<%- include('./${fichier}', { c: c }) %>`, { c }, { filename: path.join(VUES, 'appelant.ejs') });
}

/** Lead tel que l'enregistre postDevis (moteurOccasionController). */
function demandeMoteur(vehicle) {
  return {
    _id: '6b0d98838f3575ac2d3cab8e',
    captureSource: 'landing_moteurs',
    email: 'client@example.com',
    phone: '+33600000000',
    abandonedAt: new Date('2026-12-01T08:12:00Z'),
    createdAt: new Date('2026-12-01T08:12:00Z'),
    requested: { plate: 'AB123CD', ref: 'AUT-2026-12-TEST01', vehicle },
    engineQuote: { status: 'new' },
  };
}

test('demande de moteur reconditionné : étiquette « Moteur reconditionné », plus « Moteur occasion »', () => {
  const lead = demandeMoteur('Moteur reconditionné');
  assert.equal(getCaptureSourceLabel('landing_moteurs', lead).label, 'Moteur reconditionné');

  const c = toCardModel(lead, MARDI_10H);
  assert.equal(c.captureBadge.label, 'Moteur reconditionné');
  for (const vue of ['lead-ligne', 'lead-fiche']) {
    const html = rendre(vue, c);
    assert.ok(html.includes('Moteur reconditionné'), `${vue} : « Moteur reconditionné » attendu`);
    assert.ok(!html.includes('Moteur occasion'), `${vue} : plus de « Moteur occasion »`);
  }
});

test('la pièce demandée garde « reconditionné » pour les moteurs, pas pour les ponts', () => {
  assert.equal(resumeDemande(demandeMoteur('Moteur reconditionné')).piece, 'Moteur reconditionné');
  assert.equal(resumeDemande(demandeMoteur("Moteur d'occasion · Moteur complet (avec accessoires)")).piece,
    "Moteur d'occasion · Moteur complet (avec accessoires)");
  /* Landing ponts : tout y est reconditionné, le mot reste retiré. */
  assert.equal(resumeDemande({ captureSource: 'landing_ponts', requested: { vehicle: 'Boîte de transfert reconditionné(e)' } }).piece,
    'Boîte de transfert');
});

test('le connecteur (listLeads, getLead) lit la même étiquette', () => {
  const r = resumeLead(demandeMoteur('Moteur reconditionné'), {});
  assert.equal(r.source, 'Moteur reconditionné');
  assert.equal(r.part, 'Moteur reconditionné');
});

test('occasion, état à préciser, ou lead sans demande : étiquettes justes', () => {
  assert.equal(getCaptureSourceLabel('landing_moteurs', demandeMoteur("Moteur d'occasion")).label, 'Moteur occasion');
  assert.equal(getCaptureSourceLabel('landing_moteurs', demandeMoteur('Moteur (état à préciser)')).label, 'Moteur (état à préciser)');
  assert.equal(getCaptureSourceLabel('landing_moteurs', demandeMoteur('')).label, 'Moteur occasion');
  /* Appel sans le lead (anciens appelants) : inchangé. */
  assert.equal(getCaptureSourceLabel('landing_moteurs').label, 'Moteur occasion');
  /* Les autres sources ne bougent pas, même si le texte contient « reconditionné ». */
  assert.equal(getCaptureSourceLabel('landing_ponts', { requested: { vehicle: 'Boîte de transfert reconditionné(e)' } }).label, 'Pont / Transfert');
});

test('e-mail d’alerte : l’objet et le titre disent « Moteur reconditionné » et la page', () => {
  const base = { quoteRef: 'AUT-2026-12-TEST01', displayName: 'Paul Martin', email: 'client@example.com', phone: '+33600000000', plate: 'AB123CD', engineTypeLabel: '', message: '' };

  const recond = buildInternalNotification({ ...base, conditionLabel: 'Moteur reconditionné', pagePath: '/moteurs-reconditionnes' });
  assert.equal(recond.subject, '[Moteur reconditionné] AUT-2026-12-TEST01 — Paul Martin — AB123CD');
  assert.match(recond.html, /Nouveau lead — Moteur reconditionné/);
  assert.match(recond.html, /Type demandé :<\/strong> Moteur reconditionné/);
  assert.match(recond.html, /page \/moteurs-reconditionnes/);
  assert.ok(!/occasion/i.test(recond.subject + recond.html + recond.text), 'aucune mention « occasion »');
  assert.match(recond.text, /^Nouveau lead — Moteur reconditionné/);

  const occ = buildInternalNotification({ ...base, conditionLabel: "Moteur d'occasion", engineTypeLabel: 'Moteur nu (sans accessoires)', pagePath: '/moteurs' });
  assert.equal(occ.subject, '[Moteur occasion] AUT-2026-12-TEST01 — Paul Martin — AB123CD');
  assert.match(occ.html, /Nouveau lead — Moteur d&#039;occasion/);
  assert.match(occ.text, /Type demandé: Moteur d'occasion · Moteur nu \(sans accessoires\)/);

  const flou = buildInternalNotification({ ...base, conditionLabel: 'Moteur (état à préciser)', pagePath: '/moteurs' });
  assert.equal(flou.subject, '[Moteur — état à préciser] AUT-2026-12-TEST01 — Paul Martin — AB123CD');
});
