'use strict';

/* Pages légales allemandes du dépôt (src/content/legal-de, 30/11/2026).
   En ligne jusque-là : Impressum et AGB citaient carpartsfrance.fr, Hostinger,
   « Büro 3 », un numéro qui ne sonne nulle part et la plateforme européenne de
   règlement des litiges, fermée le 20/07/2025. Ce test empêche ces restes de
   revenir et vérifie les mentions que la loi allemande exige mot pour mot. */

const test = require('node:test');
const assert = require('node:assert');

const legalPagesDe = require('../../src/services/legalPagesDe');
const { getLegalPageBySlug } = require('../../src/services/legalPages');
const { buildLegalPdfBuffer } = require('../../src/services/legalPdf');

const PAGES = ['cgu', 'cgv', 'confidentialite', 'mentions-legales'];
const texte = (slug) => legalPagesDe.texteDe(slug).content;

test('les quatre pages allemandes existent, avec un titre allemand', () => {
  assert.deepEqual(legalPagesDe.slugs(), PAGES);
  assert.equal(legalPagesDe.texteDe('mentions-legales').title, 'Impressum');
  assert.equal(legalPagesDe.texteDe('cgv').title, 'Allgemeine Geschäftsbedingungen (AGB)');
  assert.equal(legalPagesDe.texteDe('confidentialite').title, 'Datenschutzerklärung');
  assert.equal(legalPagesDe.texteDe('cgu').title, 'Nutzungsbedingungen');
  assert.equal(legalPagesDe.texteDe('inconnue'), null);
});

test('aucune ancienne coordonnée, aucun texte d’attente, aucune plateforme fermée', () => {
  const interdits = [/carpartsfrance/i, /hostinger/i, /bureau 3|büro 3/i, /76 ?78/, /ec\.europa\.eu\/consumers\/odr/i,
    /à (insérer|compléter)|\[[^\]]*\]/i, /bloctel/i, /scalapay/i, /06000/];
  for (const slug of PAGES) {
    for (const motif of interdits) assert.ok(!motif.test(texte(slug)), `${slug} : ${motif}`);
  }
});

test('Impressum : les mentions du § 5 DDG', () => {
  const t = texte('mentions-legales');
  for (const attendu of ['Car Parts France SASU', '50 boulevard Stalingrad, 06300 Nice, Frankreich', 'Grundkapital: 1 EUR', '§ 18 Abs. 2 MStV', 'Killian Belabbes',
    'contact@autoliva.com', '+33 4 65 84 54 88', 'SIREN 907 510 838', 'FR61907510838', 'Render Services, Inc.']) {
    assert.ok(t.includes(attendu), attendu);
  }
});

test('AGB : Widerrufsbelehrung et Muster-Widerrufsformular du modèle légal', () => {
  const t = texte('cgv');
  for (const phrase of [
    'Sie haben das Recht, binnen vierzehn Tagen ohne Angabe von Gründen diesen Vertrag zu widerrufen.',
    'Zur Wahrung der Widerrufsfrist reicht es aus, dass Sie die Mitteilung über die Ausübung des Widerrufsrechts vor Ablauf der Widerrufsfrist absenden.',
    'Wir können die Rückzahlung verweigern, bis wir die Waren wieder zurückerhalten haben oder bis Sie den Nachweis erbracht haben, dass Sie die Waren zurückgesandt haben, je nachdem, welches der frühere Zeitpunkt ist.',
    'Sie tragen die unmittelbaren Kosten der Rücksendung der Waren.',
    'werden diese Kosten auf höchstens etwa 390 EUR geschätzt.',
    'Sie müssen für einen etwaigen Wertverlust der Waren nur aufkommen, wenn dieser Wertverlust auf einen zur Prüfung der Beschaffenheit, Eigenschaften und Funktionsweise der Waren nicht notwendigen Umgang mit ihnen zurückzuführen ist.',
    'Muster-Widerrufsformular',
    '(Wenn Sie den Vertrag widerrufen wollen, dann füllen Sie bitte dieses Formular aus und senden Sie es zurück.)',
    '(*) Unzutreffendes streichen.',
    '515 Avenue Lavoisier, 13340 Rognac',
    'Zahlungspflichtig bestellen',
    '(z. B. ein mit der Post versandter Brief oder eine E-Mail)',
    'ihre Inanspruchnahme ist unentgeltlich und wird durch diese Garantie nicht eingeschränkt',
  ]) assert.ok(t.includes(phrase), phrase);
  /* La phrase « Wir können die Rückzahlung verweigern… » n'est permise que si
     nous n'offrons pas d'enlever la marchandise (§ 357 Abs. 4 S. 2 BGB). */
  assert.ok(!/Abholung sperriger Waren|organisieren wir die Abholung/.test(t), 'une offre d’enlèvement annulerait la phrase de retenue');
  /* Les renvois internes visent des articles qui existent. */
  for (const m of t.matchAll(/Ziffer (\d+(?:\.\d+)?)/g)) {
    assert.ok(new RegExp(`(^|\\n)${m[1].replace('.', '\\.')}\\.? `).test(t), `renvoi vers la Ziffer ${m[1]}`);
  }
});

test('Datenschutzerklärung : responsable, droits, opposition, réclamation, transferts', () => {
  const t = texte('confidentialite');
  for (const attendu of ['Car Parts France SASU', 'Art. 15 DSGVO', 'Art. 17 DSGVO', 'Art. 20 DSGVO', 'Widerspruchsrecht (Art. 21 DSGVO)',
    'Beschwerderecht', 'CNIL', 'Data Privacy Framework', 'alt_vid', 'Cookies verwalten', '§ 25 Abs. 1 TDDDG', 'gclid', 'gehashter', 'in eigener Verantwortung']) {
    assert.ok(t.includes(attendu), attendu);
  }
});

test('getLegalPageBySlug : le texte du dépôt sert l’allemand, même base coupée ; le français ne bouge pas', async () => {
  const de = await getLegalPageBySlug({ slug: 'cgv', dbConnected: false, lang: 'de' });
  assert.equal(de.title, 'Allgemeine Geschäftsbedingungen (AGB)');
  assert.ok(de.contentHtml.includes('Widerrufsbelehrung'));
  assert.equal(de.deTraduite, true);
  const fr = await getLegalPageBySlug({ slug: 'cgv', dbConnected: false });
  assert.ok(!/Widerruf/.test(fr.content), 'le français reste le texte français');
});

test('PDF des AGB : produit avec les caractères allemands', async () => {
  const p = legalPagesDe.texteDe('cgv');
  const pdf = await buildLegalPdfBuffer({ title: p.title, content: p.content });
  assert.ok(Buffer.isBuffer(pdf) && pdf.length > 5000);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
});
