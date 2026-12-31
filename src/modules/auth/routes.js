import { Router } from "express";
import bcrypt from "bcryptjs";
import crypto from 'node:crypto';
import {
  OrganizationMember,
  Organization,
  Participant,
  User,
  Role,
  RegistrationIntent,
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

authRouter.get('/username-availability', async (req, res, next) => {
  try {
    const username = normalizeUsername(req.query.username);
    if (!username) throw new AppError('Username is required', 422);
    const [existing, pending] = await Promise.all([
      User.findUnique({ where: { username }, select: { id: true } }),
      RegistrationIntent.findFirst({ where: { username, status: 'PENDING', expiresAt: { gt: new Date() } }, select: { id: true } }),
    ]);
    res.json({ username, available: !existing && !pending });
  } catch (error) { next(error); }
});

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
      registrationSource = 'SELF',
      gymCode,
      referralCode,
      fitnessIndustryRelated = false,
      fitnessIndustryRole,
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

    const source = String(registrationSource).toUpperCase();
    if (!['SELF', 'GYM', 'USER_REFERRAL'].includes(source)) throw new AppError('registrationSource must be SELF, GYM, or USER_REFERRAL', 422);
    if (source === 'GYM' && !gymCode) throw new AppError('gymCode is required for gym registration', 422);
    if (source === 'USER_REFERRAL' && !referralCode) throw new AppError('referralCode is required for user referral registration', 422);
    if (source !== 'GYM' && gymCode) throw new AppError('gymCode is only valid for GYM registration', 422);
    if (source !== 'USER_REFERRAL' && referralCode) throw new AppError('referralCode is only valid for USER_REFERRAL registration', 422);
    if (typeof fitnessIndustryRelated !== 'boolean') throw new AppError('fitnessIndustryRelated must be a boolean', 422);
    const cleanFitnessRole = fitnessIndustryRole ? String(fitnessIndustryRole).toUpperCase() : null;
    if (fitnessIndustryRelated && !['GYM_OWNER', 'TRAINER', 'COACH', 'OTHER'].includes(cleanFitnessRole)) {
      throw new AppError('fitnessIndustryRole is required and must be GYM_OWNER, TRAINER, COACH, or OTHER', 422);
    }
    if (!fitnessIndustryRelated && fitnessIndustryRole) throw new AppError('fitnessIndustryRole requires fitnessIndustryRelated=true', 422);
    const gym = source === 'GYM'
      ? await Organization.findFirst({ where: { inviteCode: String(gymCode).trim().toUpperCase(), status: 'ACTIVE' } })
      : null;
    if (source === 'GYM' && !gym) throw new AppError('Active gym not found for this code', 404);
    const referrer = source === 'USER_REFERRAL'
      ? await User.findFirst({ where: { referralCode: String(referralCode).trim().toUpperCase(), status: 'ACTIVE' } })
      : null;
    if (source === 'USER_REFERRAL' && !referrer) throw new AppError('Active user not found for this referral code', 404);

    const cleanUsername = normalizeUsername(username);
    if (cleanUsername && await User.findUnique({ where: { username: cleanUsername }, select: { id: true } })) {
      throw new AppError('Username is already taken', 409);
    }
    const cleanAge = parseAge(age);
    const cleanWeight = parseWeight(weight);
    const cleanAvatar = parseAvatarUrl(avatarUrl);
    const cleanBio = parseBio(bio);
    let verifiedEmail = null;
    if (email) {
      const verification = await EmailVerification.findUnique({ where: { id: String(emailVerificationId ?? '') } });
      if (!verification || verification.email !== normalizeEmail(email) || !verification.verifiedAt || verification.consumedAt || verification.expiresAt <= new Date()) {
        throw new AppError('Email verification is required before creating a profile', 422);
      }
      verifiedEmail = verification;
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
          referralCode: crypto.randomBytes(6).toString('hex').toUpperCase(),
          registrationSource: source,
          referredByUserId: referrer?.id,
          fitnessIndustryRole: cleanFitnessRole,
          passwordHash: await bcrypt.hash(password, 12),
        },
      });

      if (gym) await tx.organizationMember.create({ data: { organizationId: gym.id, userId: createdUser.id, status: 'ACTIVE' } });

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
      .json({ user: publicUserFields(user), referral: { code: user.referralCode, link: `/register?referralCode=${user.referralCode}` }, token: signToken(user) });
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
