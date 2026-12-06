import mongoose from 'mongoose';

const dubSchema = new mongoose.Schema({
  subjectId: { type: String, required: true },
  detailPath: { type: String, default: '' },
  language: { type: String, default: '' },
  code: { type: String, default: '' },
  original: { type: Boolean, default: false },
}, { _id: false });

const providerMappingSchema = new mongoose.Schema({
  // Deterministic key: "tmdb:movie:12345" when TMDB ID is known, else "title:movie:norm:year"
  lookupKey: { type: String, required: true },
  tmdbId: { type: Number, default: null },
  type: { type: String, enum: ['movie', 'tv'], required: true },
  provider: { type: String, enum: ['moviebox', 'castle', 'hdplay4u'], required: true },

  // Permanent provider-side keys (never store expiring stream signatures here)
  keys: {
    // MovieBox
    subjectId: { type: String, default: '' },
    detailPath: { type: String, default: '' },
    dubs: { type: [dubSchema], default: [] },
    // Castle
    movieId: { type: String, default: '' },
    seasonMovieIds: { type: mongoose.Schema.Types.Mixed, default: {} }, // { "1": "movieId", ... }
    // HDPlay4u
    imdbId: { type: String, default: '' },
    watchPath: { type: String, default: '' },
    languages: { type: [String], default: [] },
    qualities: { type: [String], default: [] },
    seasons: { type: [String], default: [] }, // e.g. ["S1 (5 eps)", "S2 (6 eps)"]
  },

  // Match quality & provenance
  matchedTitle: { type: String, default: '' },
  matchedYear: { type: Number, default: null },
  matchScore: { type: Number, default: 1 }, // 0..1
  source: { type: String, enum: ['search', 'admin', 'import'], default: 'search' },

  // Lifecycle & self-healing
  status: { type: String, enum: ['ok', 'stale', 'negative', 'pinned'], default: 'ok' },
  verifiedAt: { type: Date, default: null },
  lastSuccessAt: { type: Date, default: null },
  dubsCheckedAt: { type: Date, default: null },
  failCount: { type: Number, default: 0 },
  negativeUntil: { type: Date, default: null },
  lastError: { type: String, default: '' },
  previous: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: true, versionKey: false });

providerMappingSchema.index({ lookupKey: 1, provider: 1 }, { unique: true });
providerMappingSchema.index({ tmdbId: 1, type: 1, provider: 1 }, { sparse: true });
providerMappingSchema.index({ status: 1, verifiedAt: 1 });
providerMappingSchema.index({ lastSuccessAt: -1, updatedAt: -1 });

const ProviderMapping = mongoose.models.providerMapping
  || mongoose.model('providerMapping', providerMappingSchema);

export default ProviderMapping;
