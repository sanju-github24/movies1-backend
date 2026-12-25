import express from 'express';
import { isAuthenticated, register, resetPassword, sendResetOtp, sendVerifyOtp, verifyEmail } from '../controllers/authController.js';
import { login } from '../controllers/authController.js';
import { logout } from '../controllers/authController.js';
import {
  createGoogleLinkTicket,
  exchangeGoogleCode,
  googleAuthCallback,
  startGoogleAuth,
  unlinkGoogleAccount,
} from '../controllers/googleAuthController.js';
import userAuth from '../middleware/userAuth.js';
import { getUserData } from '../controllers/userController.js';
import { rateLimitByIp } from '../utils/httpHardening.js';

const authLoginLimiter = rateLimitByIp({ windowMs: 10 * 60 * 1000, max: 20 });
const authTightLimiter = rateLimitByIp({ windowMs: 15 * 60 * 1000, max: 10 });

const authRouter = express.Router();

authRouter.post('/register', authTightLimiter, register);
authRouter.post('/login', authLoginLimiter, login);
authRouter.post('/logout', logout);
authRouter.post('/send-verify-otp',userAuth,sendVerifyOtp);
authRouter.post('/verify-account',userAuth,verifyEmail);
authRouter.get('/is-auth',userAuth,isAuthenticated);
authRouter.post('/send-reset-otp', authTightLimiter, sendResetOtp);
authRouter.post('/reset-password', authTightLimiter, resetPassword);
authRouter.get('/get-user', userAuth, getUserData);
authRouter.get('/google', startGoogleAuth);
authRouter.get('/google/callback', googleAuthCallback);
authRouter.post('/google/exchange', exchangeGoogleCode);
authRouter.post('/google/link-ticket', userAuth, createGoogleLinkTicket);
authRouter.post('/google/unlink', userAuth, unlinkGoogleAccount);
export default authRouter;