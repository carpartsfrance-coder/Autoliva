const mongoose = require('mongoose');

/* Traduction d'une catégorie (DE d'abord, puis ES/IT…). Servie uniquement si
 * translatedAt est posé ; sinon /<lang>/categorie/... fait un 301 vers le FR
 * → jamais de page à moitié traduite indexée. */
const localizedCategorySchema = new mongoose.Schema(
  {
    name: { type: String, default: '', trim: true },
    seoText: { type: String, default: '' },
    slug: { type: String, default: '', trim: true },
    /* Anciens slugs allemands, gardés pour les faire rediriger. Dix catégories
       avaient un slug forgé avant la translittération des umlauts
       (« ruckleuchten » au lieu de « rueckleuchten ») : ces URL sont dans le
       sitemap et servent de canonical depuis des mois. Changer le slug sans
       garder l'ancien les transformerait en 404. */
    slugAliases: { type: [String], default: [] },
    translatedAt: { type: Date, default: null },
    translatedBy: { type: String, default: '', trim: true },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const categorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true },
    /* Anciens slugs français, gardés à chaque renommage dans l'admin pour
       que l'ancienne adresse réponde 301 vers la nouvelle au lieu d'un 404
       (audit SEO du 11/11/2026 : les catégories renommées avaient perdu leur
       adresse). Résolus par services/redirectionsCategories.js. */
    slugAliases: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
    isHomeFeatured: { type: Boolean, default: false },
    // Affichage dans le mega-menu « Catalogue » du header + icône (nom Material Symbol).
    showInMenu: { type: Boolean, default: false },
    menuIcon: { type: String, default: '', trim: true },
    sortOrder: { type: Number, default: 0 },

    shippingClassId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShippingClass', default: null },

    seoText: { type: String, default: '' },

    /* Traductions par langue (additif : default undefined → zéro impact). */
    localizations: {
      de: { type: localizedCategorySchema, default: undefined },
      en: { type: localizedCategorySchema, default: undefined },
    },
  },
  {
    timestamps: true,
  }
);

categorySchema.index({ 'localizations.de.translatedAt': 1 });
categorySchema.index({ 'localizations.en.translatedAt': 1 });
categorySchema.index({ slugAliases: 1 });

module.exports = mongoose.model('Category', categorySchema);
