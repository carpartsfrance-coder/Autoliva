'use strict';

/* Tableau « Kompatible Fahrzeuge » des fiches allemandes (30/11/2026) : sur 16
   des 48 fiches remises dans Google, la colonne Motorisierung restait en
   français (« 136 ch, traction avant, codes boîte… ») et le modèle aussi
   (« BMW Série 3 … Berline »). Codes, références et années ne bougent pas. */

const test = require('node:test');
const assert = require('node:assert');
const { localizeProduct, traduireCompatibilite } = require('../../src/services/productI18n');
const COMPAT_DE = require('../../src/locales/compatDe.json');

const fiche = (compatibility) => ({
  name: 'Pont arrière',
  slug: 'pont-arriere',
  localizations: { de: { name: 'Hinterachsdifferential', translatedAt: new Date() } },
  compatibility,
});

test('compatibilité : la table au texte exact passe devant tout le reste', () => {
  const [c] = traduireCompatibilite([{ make: 'Audi', model: 'A4 B8 Avant (8K5)', years: '2008-2012', engine: '2.0 TDI 143 ch, traction avant, Multitronic 0AW, codes boîte LLA / MMV' }]);
  assert.equal(c.engine, '2.0 TDI 143 PS, Frontantrieb, Multitronic 0AW, Getriebecodes LLA / MMV');
  assert.equal(c.model, 'A4 B8 Avant (8K5)', '« Avant » est le nom allemand du break Audi : il reste');
  assert.equal(c.years, '2008-2012');
  assert.equal(c.make, 'Audi');
});

test('compatibilité : hors table, « ch » devient « PS » et la gamme se dit à l’allemande', () => {
  const out = traduireCompatibilite([
    { make: 'BMW', model: 'Série 3 316d Berline/Touring (F30/F31 LCI)', engine: '2.0 d 116 ch' },
    { make: 'Ford', model: 'Kuga II', engine: '2.0 TDCi AWD 136/140 ch' },
    { make: 'Mercedes-Benz', model: 'Classe A W176', engine: 'A 220 CDI 4MATIC' },
    { make: 'Audi', model: 'A3 Sportback / Berline quattro (8V)', engine: '' },
    { make: 'BMW', model: 'Série 8 G15 Coupé', engine: 'M850i xDrive' },
  ]);
  assert.deepEqual(out.map((c) => c.model), [
    '3er 316d Limousine/Touring (F30/F31 LCI)', 'Kuga II', 'A-Klasse W176', 'A3 Sportback / Limousine quattro (8V)', '8er G15 Coupé',
  ]);
  assert.deepEqual(out.map((c) => c.engine), ['2.0 d 116 PS', '2.0 TDCi AWD 136/140 PS', 'A 220 CDI 4MATIC', '', 'M850i xDrive']);
});

test('compatibilité : les codes et références traversent intacts', () => {
  const codes = ['0AM 325 025', '2.0 TFSI', 'N57N', 'xDrive35d', 'DSG7 DQ381', '2004-2015', '—'];
  const out = traduireCompatibilite(codes.map((engine) => ({ make: 'VW', model: 'Golf', engine })));
  assert.deepEqual(out.map((c) => c.engine), codes);
});

test('compatibilité : aucune traduction de la table ne garde de mot français', () => {
  /* « Version » s'écrit pareil dans les deux langues : pas dans la liste. */
  const francais = /\b(ch|boîte|essence|traction|confirmer|selon|moteurs?|équipée?|marché|sans|avec|pour|rapports|vitesses|et|ou|uniquement|certaines)\b/i;
  for (const [fr, de] of Object.entries({ ...COMPAT_DE.moteurs, ...COMPAT_DE.modeles })) {
    assert.ok(de && de !== fr, `${fr} : pas de traduction`);
    assert.ok(!francais.test(de), `${fr} → ${de} : reste du français`);
  }
});

test('localizeProduct : allemand seulement, sans toucher la fiche d’origine', () => {
  const compat = [{ make: 'BMW', model: 'Série 3 F30', engine: '3.0d 235 ch M57N2, boîte automatique, xDrive', kw: 0, ch: 0 }];
  const p = fiche(compat);
  const de = localizeProduct(p, 'de');
  assert.equal(de.compatibility[0].model, '3er F30');
  assert.equal(de.compatibility[0].engine, '3.0d 235 PS M57N2, Automatikgetriebe, xDrive');
  assert.equal(p.compatibility[0].model, 'Série 3 F30', 'la fiche française n’est pas mutée');
  assert.equal(p.compatibility[0].engine, '3.0d 235 ch M57N2, boîte automatique, xDrive');
  assert.equal(localizeProduct(fiche([]), 'de').compatibility.length, 0);
  assert.equal(localizeProduct(p, 'fr'), p, 'en français : la fiche telle quelle');
});
