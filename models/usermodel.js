import mongoose from 'mongoose';

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, trim: true, lowercase: true },
  password: { type: String, default: '' },
  googleId: { type: String, unique: true, sparse: true, trim: true, maxlength: 128 },
  avatarUrl: { type: String, default: '', trim: true, maxlength: 1000 },
  verifyOtp: { type: String, default: '' },
  verifyOtpExpireAt: { type: Number, default: 0 },
  isAccountVerified: { type: Boolean, default: false },
  resetOtp: { type: String, default: '' },
  resetOtpExpireAt: { type: Number, default: 0 },
}, { timestamps: true, strict: true });

const userModel = mongoose.models.user || mongoose.model('user', userSchema);
export default userModel;
