/**
 * Tests unitaires — délai d'expédition affiché sur la fiche produit.
 *
 * Lancé par : npm test  (aucune base de données, aucun appel réseau)
 *
 * LE BUG VÉCU : les fiches moteurs portent un délai rédigé en phrase complète
 * (« Expédition sous 3 à 5 jours »). La vue le re-préfixait : on lisait
 * « Réf. AHP · Expédition Expédition sous 3 à 5 jours » sous le titre et
 * « Expédition sous Expédition sous 3 à 5 jours » sous le prix, sur toutes
 * les fiches concernées, juste à côté du bouton d'achat.
 *
 * Contrôle statique de la vue : les deux endroits qui préfixent le délai
 * doivent d'abord vérifier si le texte porte déjà le libellé.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const VUE = path.join(__dirname, '..', '..', 'src', 'views', 'products', 'show.ejs');
const source = fs.readFileSync(VUE, 'utf8');
const lignes = source.split('\n');

test('le délai déjà libellé n’est pas re-préfixé', async (t) => {
  await t.test('le drapeau compare le délai au libellé « Expédition » traduit', () => {
    const decl = lignes.find((l) => l.includes('const _delaiPorteLibelle'));
    assert.ok(decl, 'déclaration _delaiPorteLibelle introuvable');
    assert.match(decl, /startsWith\(_libelleExpedition\)/);
    assert.match(decl, /!deliveryPromiseDays/,
      'la promesse en jours ouvrés garde son propre libellé (« Livraison »)');
  });

  await t.test('la ligne « Réf. … · Expédition » sous le titre', () => {
    const ligne = lignes.find((l) => l.includes("t('product.refPrefix')") && l.includes('delaiValeur'));
    assert.ok(ligne, 'ligne Réf. introuvable');
    assert.ok(ligne.includes('_delaiPorteLibelle'),
      'la ligne Réf. préfixe le délai sans vérifier son libellé :\n      ' + ligne.trim());
  });

  await t.test('la ligne « Expédition sous … » sous le prix', () => {
    const concernees = lignes.filter((l) => l.includes("t('product.shipUnder')"));
    assert.ok(concernees.length > 0, 'clé product.shipUnder introuvable');
    for (const ligne of concernees) {
      assert.ok(ligne.includes('_delaiPorteLibelle'),
        '« Expédition sous » est collé au délai sans vérification :\n      ' + ligne.trim());
    }
  });
});

test('le drapeau reconnaît les délais rédigés en phrase complète', async (t) => {
  /* Même expression que la vue, rejouée ici pour documenter les cas. */
  const porteLibelle = (texte, libelle = 'Expédition') =>
    !!texte && texte.toLowerCase().startsWith(libelle.trim().toLowerCase());

  await t.test('« Expédition sous 3 à 5 jours » est affiché tel quel', () => {
    assert.strictEqual(porteLibelle('Expédition sous 3 à 5 jours'), true);
    assert.strictEqual(porteLibelle('expédition sous 2 semaines'), true);
  });
  await t.test('« 3 à 5 jours » garde le préfixe', () => {
    assert.strictEqual(porteLibelle('3 à 5 jours'), false);
    assert.strictEqual(porteLibelle('Sur commande'), false);
  });
  await t.test('allemand : « Versand in 3 bis 5 Tagen »', () => {
    assert.strictEqual(porteLibelle('Versand in 3 bis 5 Tagen', 'Versand'), true);
  });
});

test('l’étape « gardez l’emballage » ne parle plus de boîte de vitesses', () => {
  /* Le bloc échange standard s'affiche aussi sur les moteurs, ponts,
     turbos : « votre ancienne boîte » y était faux. */
  const fr = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'locales', 'fr.json'), 'utf8'));
  const de = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'locales', 'de.json'), 'utf8'));
  assert.doesNotMatch(fr['product.exStep3Text'], /boîte/);
  assert.match(fr['product.exStep3Text'], /ancienne pièce/);
  assert.doesNotMatch(de['product.exStep3Text'], /Getriebe/);
});
