import { Router } from "express";
import bcrypt from "bcryptjs";
import crypto from 'node:crypto';
import {
  OrganizationMember,
  Participant,
  User,
  Role,
  UserRole,
  WhatsAppOtp,
  EmailVerification,
  prisma,
} from "../../models/index.js";
import { AppError } from "../../shared/errors.js";
import { requireAuth, signToken } from "../../shared/auth.js";
import { notifyOnboarding, sendEmailVerificationCode, sendWhatsApp } from '../../services/notifications.js';
import {
  normalizeUsername,
  parseAge,
  parseAvatarUrl,
  parseBio,
  parseWeight,
  publicUserFields,
} from "../../shared/users.js";

export const authRouter = Router();

const normalizeEmail = (email) => String(email ?? '').trim().toLowerCase();

authRouter.post('/email/request-code', async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new AppError('A valid email address is required', 422);
    const recent = await EmailVerification.findFirst({ where: { email, purpose: 'PROFILE_REGISTRATION', createdAt: { gt: new Date(Date.now() - 60_000) } } });
    if (recent) throw new AppError('Please wait before requesting another code', 429);
    const code = String(crypto.randomInt(100000, 1000000));
    const verification = await EmailVerification.create({ data: { email, codeHash: await bcrypt.hash(code, 10), expiresAt: new Date(Date.now() + 5 * 60_000) } });
    try {
      const sent = await sendEmailVerificationCode({ to: email, code });
      if (!sent) throw new Error('SMTP provider is not configured');
    } catch (error) {
      await EmailVerification.delete({ where: { id: verification.id } }).catch(() => {});
      throw new AppError('Email verification code could not be sent', 503);
    }
    res.status(202).json({ verificationId: verification.id, expiresAt: verification.expiresAt });
  } catch (error) { next(error); }
});

authRouter.post('/email/verify-code', async (req, res, next) => {
  try {
    const verificationId = String(req.body.verificationId ?? '');
    const code = String(req.body.code ?? '').trim();
    const verification = await EmailVerification.findUnique({ where: { id: verificationId } });
    if (!verification || verification.consumedAt || verification.expiresAt <= new Date() || verification.attempts >= 5) throw new AppError('Verification code is invalid or expired', 422);
    if (!(await bcrypt.compare(code, verification.codeHash))) {
      await EmailVerification.update({ where: { id: verification.id }, data: { attempts: { increment: 1 } } });
      throw new AppError('Verification code is invalid or expired', 422);
    }
    await EmailVerification.update({ where: { id: verification.id }, data: { verifiedAt: new Date() } });
    res.json({ verified: true, verificationId: verification.id, email: verification.email });
  } catch (error) { next(error); }
});

authRouter.post('/whatsapp/request-otp', async (req, res, next) => {
  try {
    const phone = String(req.body.phone ?? '').trim();
    if (!/^\+?[1-9]\d{7,14}$/.test(phone)) throw new AppError('A valid international phone number is required', 422);
    const recent = await WhatsAppOtp.findFirst({ where: { phone, purpose: 'PROFILE_REGISTRATION', createdAt: { gt: new Date(Date.now() - 60_000) } } });
    if (recent) throw new AppError('Please wait before requesting another OTP', 429);
    const code = String(crypto.randomInt(100000, 1000000));
    const otp = await WhatsAppOtp.create({ data: { phone, codeHash: await bcrypt.hash(code, 10), expiresAt: new Date(Date.now() + 5 * 60_000) } });
    try {
      const sent = await sendWhatsApp({ to: phone, text: `Your Sahaksh verification code is ${code}. It expires in 5 minutes.` });
      if (!sent) throw new Error('WhatsApp provider is not configured');
    } catch (error) {
      await WhatsAppOtp.delete({ where: { id: otp.id } }).catch(() => {});
      throw new AppError('WhatsApp OTP could not be sent', 503);
    }
    res.status(202).json({ verificationId: otp.id, expiresAt: otp.expiresAt });
  } catch (error) { next(error); }
});

authRouter.post('/whatsapp/verify-otp', async (req, res, next) => {
  try {
    const verificationId = String(req.body.verificationId ?? '');
    const code = String(req.body.code ?? '');
    const otp = await WhatsAppOtp.findUnique({ where: { id: verificationId } });
    if (!otp || otp.consumedAt || otp.expiresAt <= new Date() || otp.attempts >= 5) throw new AppError('OTP is invalid or expired', 422);
    if (!(await bcrypt.compare(code, otp.codeHash))) {
      await WhatsAppOtp.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
      throw new AppError('OTP is invalid or expired', 422);
    }
    await WhatsAppOtp.update({ where: { id: otp.id }, data: { verifiedAt: new Date() } });
    res.json({ verified: true, verificationId: otp.id, phone: otp.phone });
  } catch (error) { next(error); }
});

authRouter.post("/register", async (req, res, next) => {
  try {
    const {
      email,
      phone,
      username,
      password,
      name,
      age,
      weight,
      avatarUrl,
      bio,
      role = "VISITOR",
      phoneVerificationId,
      emailVerificationId,
    } = req.body;
    if (!password || password.length < 8 || !name || (!email && !phone))
      throw new AppError(
        "Name, contact and an 8-character password are required",
        422,
      );
    if (!["PARTICIPANT", "VISITOR"].includes(role))
      throw new AppError(
        "Only participant or visitor self-registration is allowed",
        422,
      );

    const cleanUsername = normalizeUsername(username);
    const cleanAge = parseAge(age);
    const cleanWeight = parseWeight(weight);
    const cleanAvatar = parseAvatarUrl(avatarUrl);
    const cleanBio = parseBio(bio);

    let verifiedPhone = null;
    let verifiedEmail = null;
    if (email) {
      const verification = await EmailVerification.findUnique({ where: { id: String(emailVerificationId ?? '') } });
      if (!verification || verification.email !== normalizeEmail(email) || !verification.verifiedAt || verification.consumedAt || verification.expiresAt <= new Date()) {
        throw new AppError('Email verification is required before creating a profile', 422);
      }
      verifiedEmail = verification;
    }
    if (phone) {
      const otp = await WhatsAppOtp.findUnique({ where: { id: String(phoneVerificationId ?? '') } });
      if (!otp || otp.phone !== String(phone).trim() || !otp.verifiedAt || otp.consumedAt || otp.expiresAt <= new Date()) {
        throw new AppError('WhatsApp phone verification is required before creating a profile', 422);
      }
      verifiedPhone = otp;
    }

    const roleDoc = await Role.findUnique({ where: { code: role } });
    if (!roleDoc) throw new AppError("System roles have not been seeded", 503);

    const user = await prisma.$transaction(async (tx) => {
      if (verifiedEmail) {
        const consumed = await tx.emailVerification.updateMany({
          where: {
            id: verifiedEmail.id,
            email: normalizeEmail(email),
            verifiedAt: { not: null },
            consumedAt: null,
            expiresAt: { gt: new Date() },
          },
          data: { consumedAt: new Date() },
        });
        if (consumed.count !== 1) {
          throw new AppError('Email verification is required before creating a profile', 422);
        }
      }
      if (verifiedPhone) {
        const consumed = await tx.whatsAppOtp.updateMany({
          where: {
            id: verifiedPhone.id,
            phone: String(phone).trim(),
            verifiedAt: { not: null },
            consumedAt: null,
            expiresAt: { gt: new Date() },
          },
          data: { consumedAt: new Date() },
        });
        if (consumed.count !== 1) {
          throw new AppError('WhatsApp phone verification is required before creating a profile', 422);
        }
      }

      const createdUser = await tx.user.create({
        data: {
          email: email ? normalizeEmail(email) : undefined,
          phone,
          username: cleanUsername ?? undefined,
          name: String(name).trim(),
          age: cleanAge,
          weight: cleanWeight,
          avatarUrl: cleanAvatar,
          bio: cleanBio,
          passwordHash: await bcrypt.hash(password, 12),
        },
      });

      await tx.userRole.create({
        data: { userId: createdUser.id, roleId: roleDoc.id, scopeType: "GLOBAL" },
      });
      if (role === "PARTICIPANT") {
        await tx.participant.create({
          data: {
            userId: createdUser.id,
            displayName: createdUser.name,
            weight: cleanWeight ?? undefined,
          },
        });
      }
      return createdUser;
    });
    void notifyOnboarding(user, role).catch((error) => console.error('[notifications] onboarding failed:', error));
    res
      .status(201)
      .json({ user: publicUserFields(user), token: signToken(user) });
  } catch (error) {
    next(error);
  }
});

authRouter.post("/login", async (req, res, next) => {
  try {
    const { email, phone, username, identifier, password } = req.body;
    let where;
    if (email) {
      where = { email: String(email).toLowerCase() };
    } else if (username) {
      where = { username: String(username).trim().toLowerCase() };
    } else if (phone) {
      where = { phone: String(phone).trim() };
    } else if (identifier) {
      const raw = String(identifier).trim();
      where = raw.includes("@")
        ? { email: raw.toLowerCase() }
        : { OR: [{ username: raw.toLowerCase() }, { phone: raw }] };
    } else {
      throw new AppError("Email, phone, or username is required", 422);
    }

    const user = await User.findFirst({ where });
    if (!user || !(await bcrypt.compare(password ?? "", user.passwordHash)))
      throw new AppError("Invalid credentials", 401);
    if (user.status !== "ACTIVE")
      throw new AppError("Account is not active", 403);
    res.json({ user: publicUserFields(user), token: signToken(user) });
  } catch (error) {
    next(error);
  }
});

authRouter.get("/me", requireAuth, async (req, res, next) => {
  try {
    const [participant, memberships] = await Promise.all([
      Participant.findUnique({ where: { userId: req.user.id } }),
      OrganizationMember.findMany({
        where: { userId: req.user.id, status: "ACTIVE" },
        include: { organization: true },
      }),
    ]);
    res.json({
      user: publicUserFields(req.user),
      roles: req.roles.map((r) => ({
        code: r.role.code,
        scopeType: r.scopeType,
        scopeId: r.scopeId,
      })),
      organizations: memberships.map((m) => m.organization),
      assignedEventIds: req.roles
        .filter((r) => r.scopeType === "EVENT")
        .map((r) => r.scopeId),
      participant,
    });
  } catch (error) {
    next(error);
  }
});

authRouter.post("/logout", requireAuth, async (req, res, next) => {
  try {
    await User.update({
      where: { id: req.user.id },
      data: { tokenVersion: { increment: 1 } },
    });
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});
