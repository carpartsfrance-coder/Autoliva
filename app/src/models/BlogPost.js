const mongoose = require('mongoose');

/* Une langue traduite de l'article (DE, EN). Une FONCTION, pas un objet
   partagé : Mongoose lit la définition, et deux clés qui pointeraient vers le
   même objet littéral partageraient ses sous-objets. */
function localeBlog() {
  return {
    title: { type: String, default: '', trim: true },
    excerpt: { type: String, default: '', trim: true },
    contentHtml: { type: String, default: '', trim: true },
    contentMarkdown: { type: String, default: '', trim: true },
    seo: {
      primaryKeyword: { type: String, default: '', trim: true },
      metaTitle: { type: String, default: '', trim: true },
      metaDescription: { type: String, default: '', trim: true },
    },
    /* Voir Product : empreinte du texte source, pas `updatedAt`. */
    sourceHash: { type: String, default: '', trim: true },
    failedHash: { type: String, default: '', trim: true },
    failedCount: { type: Number, default: 0 },
    failedAt: { type: Date, default: null },
    translatedAt: { type: Date, default: null },
    translatedBy: { type: String, default: '', trim: true }, // ex: 'claude-sonnet-4-6'
    translationBucket: { type: String, default: '', trim: true }, // 'technical' | 'comparative' | 'simple'
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: String, default: '', trim: true },
    reviewerRole: { type: String, default: '', trim: true },
  };
}

const blogPostSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true, lowercase: true, unique: true },

    excerpt: { type: String, default: '', trim: true },
    contentHtml: { type: String, default: '', trim: true },
    contentMarkdown: { type: String, default: '', trim: true },

    coverImageUrl: { type: String, default: '', trim: true },

    category: {
      slug: { type: String, default: '', trim: true, lowercase: true },
      label: { type: String, default: '', trim: true },
    },

    authorName: { type: String, default: 'Expert CarParts', trim: true },

    /* Relecture humaine (plan SEO du 14/09/2026, A12). Remplis à la main dans
       l'admin, par la personne qui a VRAIMENT relu l'article : ce sont eux, et
       eux seuls, qui mettent un nom de personne en signature et dans le
       JSON-LD. Vides → l'article est signé par l'équipe. */
    reviewedBy: { type: String, default: '', trim: true },
    reviewerRole: { type: String, default: '', trim: true },
    reviewedAt: { type: Date, default: null },

    readingTimeMinutes: { type: Number, default: 0, min: 0, max: 120 },

    relatedProductIds: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Product',
        },
      ],
      default: [],
    },

    isFeatured: { type: Boolean, default: false },
    isHomeFeatured: { type: Boolean, default: false },
    isPublished: { type: Boolean, default: false },
    publishedAt: { type: Date, default: null },
    newsletterSentAt: { type: Date, default: null },

    seo: {
      primaryKeyword: { type: String, default: '', trim: true },
      metaTitle: { type: String, default: '', trim: true },
      metaDescription: { type: String, default: '', trim: true },
      metaRobots: { type: String, default: '', trim: true },
      ogImageUrl: { type: String, default: '', trim: true },
      canonicalPath: { type: String, default: '', trim: true },
    },

    /* Versions traduites de l'article. Le FR (champs racine) reste la source
     * canonique. Chaque locale dans `localizations` est générée par batch
     * (script translate-blog-de.js → Anthropic API) puis relue/corrigée
     * humainement (champ `reviewedAt` non null = validé prod).
     *
     * Tant qu'une locale n'a pas de `translatedAt`, l'article n'est pas
     * exposé dans cette langue (fallback FR ou article masqué selon la
     * route). */
    localizations: {
      de: localeBlog(),
      en: localeBlog(),
    },
  },
  {
    timestamps: true,
  }
);

/* Listing du blog et articles de l'accueil : publiés, du plus récent au plus
   ancien. La collection ne pesait que 45 Mo, mais relue à chaque page. */
blogPostSchema.index({ isPublished: 1, publishedAt: -1 });

module.exports = mongoose.model('BlogPost', blogPostSchema);
