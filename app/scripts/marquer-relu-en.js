'use strict';

/* Marque des traductions ANGLAISES comme relues par une personne.
 *
 * C'est le seul geste qui fait entrer une page anglaise dans Google (avec
 * EN_INDEXABLE=1) : `localizations.en.reviewedAt` (services/politiqueAnglais.js).
 * Il doit donc rester un acte humain, nominatif, page par page : pas de
 * « tout marquer », pas d'appel depuis un cron.
 *
 * Usage (depuis app/) :
 *   node scripts/marquer-relu-en.js --etat                         # combien traduites / relues
 *   node scripts/marquer-relu-en.js --type products --ids a,b --par "Prénom Nom"            # essai
 *   node scripts/marquer-relu-en.js --type products --ids a,b --par "Prénom Nom" --appliquer
 *   node scripts/marquer-relu-en.js --type legal --ids cgv,mentions-legales --par "Cabinet X" --appliquer
 *
 * --type : products | categories | blog | legal (les pages légales sont
 * désignées par leur slug, le reste par l'ObjectId).
 */

const path = require('path');
for (const key of ['MONGODB_URI']) if (process.env[key] === '') delete process.env[key];
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const MODELES = {
  products: { fichier: 'Product', cle: '_id' },
  categories: { fichier: 'Category', cle: '_id' },
  blog: { fichier: 'BlogPost', cle: '_id' },
  legal: { fichier: 'LegalPage', cle: 'slug' },
};

function lireOptions(argv) {
  const val = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  return {
    etat: argv.includes('--etat'),
    appliquer: argv.includes('--appliquer'),
    type: MODELES[val('--type', '')] ? val('--type', '') : '',
    ids: val('--ids', '').split(',').map((s) => s.trim()).filter(Boolean),
    par: val('--par', '').trim(),
  };
}

/** Les erreurs de saisie, avant toute connexion. */
function verifier(o) {
  if (o.etat) return '';
  if (!o.type) return '--type products|categories|blog|legal manquant';
  if (!o.ids.length) return '--ids manquant : on marque des pages précises, jamais tout un type';
  if (!o.par) return '--par « Prénom Nom » manquant : la relecture est nominative';
  return '';
}

async function main() {
  const o = lireOptions(process.argv);
  const erreur = verifier(o);
  if (erreur) throw new Error(erreur);
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI manquante');

  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    if (o.etat) {
      for (const [type, m] of Object.entries(MODELES)) {
        const Model = require(`../src/models/${m.fichier}`);
        const traduites = await Model.countDocuments({ 'localizations.en.translatedAt': { $ne: null } });
        const relues = await Model.countDocuments({ 'localizations.en.reviewedAt': { $ne: null } });
        console.log(`${type.padEnd(11)} ${String(traduites).padStart(6)} traduite(s)  ${String(relues).padStart(6)} relue(s)`);
      }
      return;
    }
    const m = MODELES[o.type];
    const Model = require(`../src/models/${m.fichier}`);
    const docs = await Model.find({ [m.cle]: { $in: o.ids } }).select(`${m.cle} name title localizations.en`).lean();
    for (const d of docs) {
      const en = (d.localizations && d.localizations.en) || {};
      const titre = en.name || en.title || d.name || d.title || d[m.cle];
      if (!en.translatedAt) { console.log(`  — ${d[m.cle]} : pas de traduction anglaise, ignorée`); continue; }
      console.log(`  ${o.appliquer ? '✓' : '·'} ${d[m.cle]} « ${String(titre).slice(0, 60)} »`);
      if (o.appliquer) {
        await Model.updateOne({ _id: d._id }, { $set: { 'localizations.en.reviewedAt': new Date(), 'localizations.en.reviewedBy': o.par } });
      }
    }
    const absents = o.ids.filter((id) => !docs.some((d) => String(d[m.cle]) === id));
    if (absents.length) console.log(`  introuvable(s) : ${absents.join(', ')}`);
    if (!o.appliquer) console.log('\nEssai : rien écrit. Relance avec --appliquer.');
  } finally {
    await mongoose.disconnect();
  }
}

module.exports = { lireOptions, verifier };

if (require.main === module) {
  main().catch((e) => { console.error('\n❌', e && e.message ? e.message : e); process.exit(1); });
}
