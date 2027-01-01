// Re-export the Prisma client and all model namespaces so route files can
// import them exactly as before:  import { User, Role, ... } from '../../models/index.js'
//
// Each exported name is a Prisma delegate — it has .findUnique / .findMany /
// .create / .update / .delete etc., which are the Prisma equivalents of the
// Mongoose Model methods used throughout the codebase.

export { prisma } from '../config/database.js';
import { prisma } from '../config/database.js';

export const User                    = prisma.user;
export const SiteSettings            = prisma.siteSettings;
export const WhatsAppOtp             = prisma.whatsAppOtp;
export const EmailVerification       = prisma.emailVerification;
export const Sponsor                 = prisma.sponsor;
export const Task                    = prisma.task;
export const Role                    = prisma.role;
export const UserRole                = prisma.userRole;
export const Organization            = prisma.organization;
export const OrganizationMember      = prisma.organizationMember;
export const Event                   = prisma.event;
export const EventOrganization       = prisma.eventOrganization;
export const RegistrationIntent      = prisma.registrationIntent;
export const Participant             = prisma.participant;
export const EventRegistration       = prisma.eventRegistration;
export const Competition             = prisma.competition;
export const Category                = prisma.category;
export const RegistrationCompetition = prisma.registrationCompetition;
export const EventPricing            = prisma.eventPricing;
export const DiscountCoupon          = prisma.discountCoupon;
export const Order                   = prisma.order;
export const OrderItem               = prisma.orderItem;
export const Payment                 = prisma.payment;
export const Refund                  = prisma.refund;
export const Ticket                  = prisma.ticket;
export const Checkin                 = prisma.checkin;
export const Result                  = prisma.result;
export const ResultAttempt           = prisma.resultAttempt;
export const Vote                    = prisma.vote;
export const Comment                 = prisma.comment;
export const Commission              = prisma.commission;
export const Media                   = prisma.media;
export const MediaLike               = prisma.mediaLike;
export const MediaComment            = prisma.mediaComment;
export const AuditLog                = prisma.auditLog;

export const ALL_MODELS = {
  User, SiteSettings, WhatsAppOtp, Sponsor, Task, Role, UserRole, Organization, OrganizationMember,
  Event, EventOrganization, RegistrationIntent, Participant, EventRegistration, EmailVerification,
  Competition, Category, RegistrationCompetition, EventPricing, DiscountCoupon,
  Order, OrderItem, Payment, Refund, Ticket, Checkin,
  Result, ResultAttempt, Vote, Comment, Commission, Media, MediaLike, MediaComment, AuditLog,
};
