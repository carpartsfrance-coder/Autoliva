'use strict';

/* Traduction DE des pages légales (mentions, CGV, CGU, confidentialité…).
 *
 * Ces textes engagent l'entreprise : on prend gpt-4o plutôt que mini, et on
 * refuse d'écrire une traduction qui aurait perdu une donnée vérifiable —
 * SIREN, numéro de TVA, adresse, e-mail. Une clause mal traduite se répare ;
 * un numéro de TVA faux dans un Impressum, non.
 *
 * ⚠️ Une traduction n'est pas une mise en conformité. Le droit allemand a ses
 * propres exigences (Impressum § 5 TMG, Widerrufsbelehrung § 312d BGB) que le
 * texte français ne couvre pas forcément. Faire relire.
 *
 * Usage :
 *   node scripts/translate-legal-de.js              # essai à blanc
 *   node scripts/translate-legal-de.js --appliquer
 *   node scripts/translate-legal-de.js --lang=en [--appliquer]
 *
 * En anglais, l'écrit n'est qu'un BROUILLON : la page /en/legal/… n'est
 * servie qu'une fois `localizations.en.reviewedAt` rempli (services/legalPages.js),
 * c'est-à-dire après relecture par un juriste. Le droit britannique (Consumer
 * Contracts Regulations 2013, Consumer Rights Act 2015, UK GDPR) n'est pas le
 * droit français : traduire ne suffit pas.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const translator = require('../src/services/productTranslator');

const MODELE = 'gpt-4o';
const LANG = (process.argv.find((a) => a.startsWith('--lang=')) || '').split('=')[1] === 'en' ? 'en' : 'de';

/* Consigne propre aux textes juridiques anglais. Sans elle, le transport
   reprenait la consigne des FICHES PRODUIT (« style commercial et SEO »). */
const CONSIGNE_EN = [
  'Tu traduis un texte juridique d\'un site e-commerce français du français vers l\'anglais britannique.',
  'Traduction FIDÈLE et sobre : ne reformule pas, n\'ajoute ni ne retire aucune clause, ne résume rien.',
  'Garde à l\'identique : SIREN, numéros de TVA, adresses, e-mails, téléphones, montants, délais, références d\'articles de loi.',
  'Les références au droit français restent des références au droit français (« article L221-18 du Code de la consommation » → « Article L221-18 of the French Consumer Code »).',
  'Conserve la mise en forme (HTML, titres, listes) à l\'identique.',
  'Réponds UNIQUEMENT par un JSON valide { "title": "...", "content": "..." }.',
].join('\n');

/* Ce qui doit se retrouver À L'IDENTIQUE dans la version allemande. */
const INVARIANTS = [
  /\b\d{3}\s?\d{3}\s?\d{3}\b/g,          // SIREN
  /\bFR\d{11}\b/g,                        // TVA intracommunautaire
  /[\w.+-]+@[\w.-]+\.\w+/g,               // e-mails
  /\b0\d[\s.]?(?:\d{2}[\s.]?){4}\b/g,     // téléphones FR
  /\b\d{5}\b/g,                           // codes postaux
];

function donneesVerifiables(texte) {
  const out = new Set();
  for (const re of INVARIANTS) {
    for (const m of String(texte || '').matchAll(re)) out.add(m[0].replace(/\s/g, ''));
  }
  return out;
}

async function main() {
  const appliquer = process.argv.includes('--appliquer');
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI manquante');
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY manquante');

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  const LegalPage = require('../src/models/LegalPage');

  const pages = await LegalPage.find({}).lean();
  console.log(pages.length + ' page(s)' + (appliquer ? '' : ' — ESSAI À BLANC') + ', modèle ' + MODELE + ', langue ' + LANG
    + (LANG === 'en' ? ' (brouillon : non servi avant relecture)' : '') + '\n');

  let ok = 0; let refus = 0;
  for (const page of pages) {
    const source = { title: page.title || '', content: page.content || '' };
    if (!source.content.trim()) { console.log('  — ' + page.slug + ' : vide, ignorée'); continue; }

    let de;
    try {
      de = LANG === 'en'
        ? await translator._impl.callOpenAI(source, {
          apiKey, model: MODELE, systemPrompt: CONSIGNE_EN,
          userPrompt: 'Traduis ce JSON en anglais britannique (mêmes clés) :\n' + JSON.stringify(source),
        })
        : await translator._impl.callOpenAI(source, { apiKey, model: MODELE });
    } catch (e) {
      console.log('  ✗ ' + page.slug + ' : ' + e.message);
      continue;
    }

    const attendues = donneesVerifiables(source.content);
    const obtenues = donneesVerifiables(de && de.content);
    const perdues = [...attendues].filter((v) => !obtenues.has(v));
    if (perdues.length) {
      refus++;
      console.log('  ⚠ ' + page.slug + ' : données perdues → ' + perdues.slice(0, 5).join(', ') + ' — NON écrite');
      continue;
    }

    console.log('  ✓ ' + page.slug + ' → « ' + String(de.title || '').slice(0, 55) + ' » ('
      + String(de.content || '').length + ' car., ' + attendues.size + ' donnée(s) préservée(s))');
    ok++;

    if (appliquer) {
      await LegalPage.updateOne({ _id: page._id }, {
        $set: {
          [`localizations.${LANG}.title`]: de.title || page.title,
          [`localizations.${LANG}.content`]: de.content,
          [`localizations.${LANG}.translatedAt`]: new Date(),
          [`localizations.${LANG}.translatedBy`]: MODELE,
          [`localizations.${LANG}.reviewedAt`]: null,
        },
      });
    }
  }

  console.log('\n' + ok + ' traduite(s), ' + refus + ' refusée(s) pour perte de donnée.');
  if (!appliquer) console.log('Rien écrit. Relance avec --appliquer.');
  else if (LANG === 'en') console.log('⚠️ Brouillons anglais écrits, NON servis : un juriste relit, puis on remplit localizations.en.reviewedAt.');
  else console.log('⚠️ Traduction ≠ conformité : faire relire l’Impressum et la Widerrufsbelehrung.');
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((e) => { console.error('\n❌', e && e.message ? e.message : e); process.exit(1); });
}
