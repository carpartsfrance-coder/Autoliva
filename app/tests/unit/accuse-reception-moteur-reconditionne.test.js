'use strict';

// Accusé de réception des demandes moteur : la landing /moteurs-reconditionnes
// ne doit pas promettre les conditions des moteurs d'occasion (48 à 72h,
// kilométrage certifié, banc d'essai, réponse sous 24h).
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAckEmailHtml } = require('../../src/controllers/moteurOccasionController');

const brandObj = { PHONE_MOTEUR: '04 65 84 85 39', PHONE_MOTEUR_INTL: '+33465848539' };
const base = { firstName: 'Paul', quoteRef: 'AUT-2026-11-ABC123', plate: 'AB123CD', engineTypeLabel: '', baseUrl: '', brandObj };

test('accusé reconditionné : garantie 1 an, livraison 5 à 10 jours, échange standard', () => {
  const html = buildAckEmailHtml({ ...base, recond: true });
  assert.match(html, /Moteur reconditionné \(échange standard\)/);
  assert.match(html, /5 à 10 jours selon le moteur/);
  assert.match(html, /Garantie 1 an/);
  assert.match(html, /consigne/i);
});

test('accusé reconditionné : aucune promesse propre aux moteurs d’occasion', () => {
  const html = buildAckEmailHtml({ ...base, recond: true });
  for (const interdit of ['48 à 72h', 'Kilométrage certifié', "banc d'essai", 'Banc d', '24 heures', '24h']) {
    assert.ok(!html.includes(interdit), `ne doit pas contenir « ${interdit} »`);
  }
});

test('accusé occasion (par défaut) : inchangé', () => {
  const html = buildAckEmailHtml(base);
  assert.match(html, /48 à 72h/);
  assert.match(html, /Kilométrage certifié/);
  assert.match(html, /sous 24 heures ouvrées/);
});
