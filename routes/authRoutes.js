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


const authRouter = express.Router();

authRouter.post('/register', register);
authRouter.post('/login', login);
authRouter.post('/logout', logout);
authRouter.post('/send-verify-otp',userAuth,sendVerifyOtp);
authRouter.post('/verify-account',userAuth,verifyEmail);
authRouter.get('/is-auth',userAuth,isAuthenticated);
authRouter.post('/send-reset-otp',sendResetOtp);
authRouter.post('/reset-password',resetPassword);
authRouter.get('/get-user', userAuth, getUserData);
authRouter.get('/google', startGoogleAuth);
authRouter.get('/google/callback', googleAuthCallback);
authRouter.post('/google/exchange', exchangeGoogleCode);
authRouter.post('/google/link-ticket', userAuth, createGoogleLinkTicket);
authRouter.post('/google/unlink', userAuth, unlinkGoogleAccount);
export default authRouter;