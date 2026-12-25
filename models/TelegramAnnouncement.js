import mongoose from 'mongoose';

const telegramAnnouncementSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  langs: { type: [String], default: [] },
  quals: { type: [String], default: [] },
  print: { type: String, default: '' },
  epCount: { type: Number, default: 0 },
  epTags: { type: [String], default: [] },
  lastChangeNote: { type: String, default: '' },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 45 * 86400_000) },
}, { timestamps: true, versionKey: false });

telegramAnnouncementSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const TelegramAnnouncement = mongoose.models.telegramAnnouncement
  || mongoose.model('telegramAnnouncement', telegramAnnouncementSchema);

export default TelegramAnnouncement;
