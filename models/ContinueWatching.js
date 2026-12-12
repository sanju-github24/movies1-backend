import mongoose from 'mongoose';

const continueWatchingSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true, maxlength: 128 },
    id: { type: String, required: true, trim: true, maxlength: 220 },
    slug: { type: String, required: true, trim: true, maxlength: 220 },
    type: { type: String, enum: ['movie', 'tv'], default: 'movie' },
    content_type: { type: String, enum: ['movie', 'tv'], default: 'movie' },
    title: { type: String, default: '', trim: true, maxlength: 300 },
    poster: { type: String, default: '', maxlength: 1000 },
    backdrop: { type: String, default: '', maxlength: 1000 },
    still: { type: String, default: '', maxlength: 1000 },
    logo: { type: String, default: '', maxlength: 1000 },
    tmdb_id: { type: mongoose.Schema.Types.Mixed, default: null },
    imdb_id: { type: String, default: null, maxlength: 64 },
    source: { type: String, default: null, maxlength: 64 },
    mxWebUrl: { type: String, default: null, maxlength: 1000 },
    mxId: { type: String, default: null, maxlength: 120 },
    mxType: { type: String, default: null, maxlength: 32 },
    path: { type: String, default: null, maxlength: 1000 },
    season: { type: Number, default: null },
    episode: { type: Number, default: null },
    episodeTitle: { type: String, default: null, maxlength: 300 },
    epTitle: { type: String, default: null, maxlength: 300 },
    next: { type: mongoose.Schema.Types.Mixed, default: null },
    nextUp: { type: Boolean, default: false },
    time: { type: Number, default: 0 },
    duration: { type: Number, default: 0 },
    updatedAt: { type: Number, default: () => Date.now(), index: true },

    // Audio language preference remembered for this title/series
    audioLang: { type: String, trim: true, maxlength: 12 },
    audioLabel: { type: String, trim: true, maxlength: 24 },
    multiLang: { type: Boolean, default: false },
  },
  { strict: true, versionKey: false }
);

continueWatchingSchema.index({ userId: 1, slug: 1 }, { unique: true });
continueWatchingSchema.index({ userId: 1, updatedAt: -1 });

const ContinueWatching =
  mongoose.models.ContinueWatching ||
  mongoose.model('ContinueWatching', continueWatchingSchema);

export default ContinueWatching;
