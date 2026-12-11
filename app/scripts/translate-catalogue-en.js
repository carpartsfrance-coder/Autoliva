'use strict';

/* Traduction ANGLAISE (britannique) du catalogue : fiches et catégories.
 *
 * Trois modes, du plus sûr au plus engageant :
 *
 *   --estimate   ne contacte AUCUNE API : compte ce qui reste à traduire et
 *                chiffre le coût. Lit la base, n'écrit rien.
 *   (défaut)     DRY-RUN : traduit un petit lot (10 par défaut) et écrit le
 *                résultat dans tmp/translations-en/ pour relecture. N'écrit
 *                RIEN en base. Coûte quelques centimes.
 *   --apply      écrit Product/Category.localizations.en en base.
 *
 * Ce qui est écrit n'est jamais marqué relu (`reviewedAt` reste vide) : la
 * page anglaise est servie quand SITE_ANGLAIS=1, mais reste en noindex tant
 * qu'une personne ne l'a pas relue. Aucune traduction machine n'entre dans
 * Google par ce script.
 *
 * Usage (depuis app/, OPENAI_API_KEY et MONGODB_URI dans .env) :
 *   node scripts/translate-catalogue-en.js --estimate
 *   node scripts/translate-catalogue-en.js --limit 10
 *   node scripts/translate-catalogue-en.js --apply --limit 200
 *   node scripts/translate-catalogue-en.js --type categories --apply
 *
 * Options : --type products|categories (défaut products), --limit N,
 * --ids a,b,c, --retranslate, --model gpt-4o-mini|gpt-4o.
 * Env : CONCURRENCY (défaut 5).
 */

const fs = require('fs');
const path = require('path');

for (const key of ['OPENAI_API_KEY', 'MONGODB_URI']) {
  if (process.env[key] === '') delete process.env[key];
}
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const translatorEn = require('../src/services/productTranslatorEn');
const base = require('../src/services/productTranslator');

const CHAMPS_FICHE = 'name shortDescription description keyPoints inclusions exclusions specs '
  + 'reconditioningSteps faqs seo badges shippingDelayText';

function lireOptions(argv) {
  const has = (n) => argv.includes(n);
  const val = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  const estimate = has('--estimate');
  const apply = has('--apply') && !estimate;
  const limitBrut = parseInt(val('--limit', '0'), 10) || 0;
  return {
    type: val('--type', 'products') === 'categories' ? 'categories' : 'products',
    estimate,
    apply,
    dryRun: !estimate && !apply,
    /* Un dry-run sans limite traduirait tout le catalogue pour un fichier que
       personne ne relira en entier : 10 par défaut. */
    limit: limitBrut || (!estimate && !apply ? 10 : 0),
    retranslate: has('--retranslate'),
    model: val('--model', 'gpt-4o-mini'),
    ids: val('--ids', '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

function filtreAFaire(o) {
  const f = {};
  if (o.ids.length) f._id = { $in: o.ids };
  else if (!o.retranslate) f['localizations.en.translatedAt'] = { $in: [null, undefined] };
  if (o.type === 'products') f.isPublished = true;
  return f;
}

function dossierSortie() {
  const dir = path.join(__dirname, '..', '..', 'tmp', 'translations-en');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function estimer(Model, o) {
  const docs = await Model.find(filtreAFaire(o)).select(o.type === 'products' ? CHAMPS_FICHE : 'name seoText').lean();
  let entree = 0; let sortie = 0;
  for (const d of docs) {
    const j = o.type === 'products'
      ? translatorEn.estimerJetons(d)
      : { entree: Math.ceil(((d.name || '').length + (d.seoText || '').length) / 4) + 800, sortie: Math.ceil(((d.name || '').length + (d.seoText || '').length) / 3.6) };
    entree += j.entree; sortie += j.sortie;
  }
  console.log(`${docs.length} ${o.type === 'products' ? 'fiche(s) publiée(s)' : 'catégorie(s)'} sans traduction anglaise.`);
  for (const model of Object.keys(translatorEn.TARIFS)) {
    const usd = translatorEn.estimerCout({ entree, sortie }, model);
    console.log(`  ${model.padEnd(12)} ≈ ${usd.toFixed(2)} $ (${Math.round(entree / 1000)}k jetons en entrée, ${Math.round(sortie / 1000)}k en sortie)`);
  }
  console.log('Estimation à ±30 % : aucune API n\'a été appelée.');
}

async function traduireCategorie(c, { apiKey, model }) {
  const fields = { name: c.name };
  if (typeof c.seoText === 'string' && c.seoText.trim()) fields.seoText = c.seoText;
  const en = await base._impl.callOpenAI(fields, {
    apiKey,
    model,
    systemPrompt: translatorEn.buildSystemPrompt(),
    userPrompt: 'Traduis en anglais britannique les valeurs de ce JSON (mêmes clés) :\n' + JSON.stringify(fields),
  });
  const name = (en && typeof en.name === 'string' && en.name.trim()) ? en.name.trim() : c.name;
  return {
    name,
    seoText: (en && typeof en.seoText === 'string') ? en.seoText : '',
    slug: translatorEn.englishSlug(name),
    translatedAt: new Date(),
    translatedBy: 'openai:' + model,
  };
}

async function main() {
  const o = lireOptions(process.argv);
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI manquante');
  const apiKey = process.env.OPENAI_API_KEY;
  if (!o.estimate && !apiKey) throw new Error('OPENAI_API_KEY manquante (inutile avec --estimate)');

  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MONGODB_URI);
  const Model = o.type === 'products' ? require('../src/models/Product') : require('../src/models/Category');

  try {
    if (o.estimate) { await estimer(Model, o); return; }

    let q = Model.find(filtreAFaire(o)).select(o.type === 'products' ? CHAMPS_FICHE : 'name slug seoText');
    if (o.limit) q = q.limit(o.limit);
    const docs = await q.lean();
    const mode = o.apply ? 'APPLY (écriture en base, sans relecture : reste hors Google)' : 'DRY-RUN (rien en base)';
    console.log(`${docs.length} ${o.type} à traduire — ${o.model} — ${mode}\n`);
    if (!docs.length) return;

    const concurrency = Math.max(1, parseInt(process.env.CONCURRENCY || '5', 10));
    const sortie = [];
    let curseur = 0; let ok = 0; let refus = 0; let erreurs = 0;

    async function worker() {
      while (curseur < docs.length) {
        const d = docs[curseur++];
        try {
          const en = o.type === 'products'
            ? await translatorEn.translateProduct(d, { apiKey, model: o.model })
            : await traduireCategorie(d, { apiKey, model: o.model });
          const conflit = o.type === 'products' ? translatorEn.etatIncoherent(en, d) : '';
          if (conflit) {
            refus++;
            console.log(`⚠ refusée — ${conflit} — ${String(d.name).slice(0, 50)}`);
            continue;
          }
          if (o.apply) await Model.updateOne({ _id: d._id }, { $set: { 'localizations.en': en } });
          else sortie.push({ id: String(d._id), fr: d.name, en });
          ok++;
        } catch (e) {
          erreurs++;
          console.log(`✗ ${String(d.name || d._id).slice(0, 55)} → ${e.message}`);
        }
        const fait = ok + refus + erreurs;
        if (fait % 10 === 0 || fait === docs.length) process.stdout.write(`\r… ${fait}/${docs.length} (ok ${ok}, refus ${refus}, erreurs ${erreurs})   `);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, docs.length) }, worker));

    console.log(`\n\nTerminé : ${ok} traduite(s), ${refus} refusée(s) pour état incohérent, ${erreurs} erreur(s).`);
    if (!o.apply) {
      const fichier = path.join(dossierSortie(), `${o.type}-${Date.now()}.json`);
      fs.writeFileSync(fichier, JSON.stringify(sortie, null, 2), 'utf8');
      console.log(`DRY-RUN → ${fichier}\nRelis-le, puis relance avec --apply.`);
    }
  } finally {
    await mongoose.disconnect();
  }
}

module.exports = { main, lireOptions, filtreAFaire };

if (require.main === module) {
  main().catch((e) => { console.error('\n❌', e && e.message ? e.message : e); process.exit(1); });
}
