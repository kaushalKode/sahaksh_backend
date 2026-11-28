import mongoose from "mongoose";

const { Schema, model, models } = mongoose;
const ObjectId = Schema.Types.ObjectId;
const base = { timestamps: true, versionKey: false };
const getModel = (name, schema) => models[name] ?? model(name, schema);
const money = { type: Number, min: 0, required: true };
const ref = (name, required = true, indexed = true) => ({
  type: ObjectId,
  ref: name,
  required,
  index: indexed,
});
const slug = {
  type: String,
  trim: true,
  lowercase: true,
  match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
};

const userSchema = new Schema(
  {
    email: {
      type: String,
      trim: true,
      lowercase: true,
      unique: true,
      sparse: true,
      match: /^\S+@\S+\.\S+$/,
    },
    phone: { type: String, trim: true, unique: true, sparse: true },
    passwordHash: { type: String, required: true, select: false },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    tokenVersion: { type: Number, default: 0, min: 0, select: false },
    status: {
      type: String,
      enum: ["ACTIVE", "SUSPENDED", "PENDING"],
      default: "ACTIVE",
    },
  },
  base,
);
userSchema.pre("validate", function validateContact() {
  if (!this.email && !this.phone)
    throw new Error("An email or phone is required");
});
export const User = getModel("User", userSchema);

export const Role = getModel(
  "Role",
  new Schema(
    {
      code: {
        type: String,
        required: true,
        unique: true,
        enum: ["OWNER", "EVENT_ADMIN", "ORG_ADMIN", "PARTICIPANT", "VISITOR"],
      },
      name: { type: String, required: true },
    },
    base,
  ),
);
const userRoleSchema = new Schema(
  {
    userId: ref("User"),
    roleId: ref("Role"),
    scopeType: {
      type: String,
      enum: ["GLOBAL", "EVENT", "ORGANIZATION"],
      required: true,
    },
    scopeId: { type: ObjectId, default: null },
  },
  base,
);
userRoleSchema.index(
  { userId: 1, roleId: 1, scopeType: 1, scopeId: 1 },
  { unique: true },
);
userRoleSchema.pre("validate", function validateScope() {
  if ((this.scopeType === "GLOBAL") !== !this.scopeId)
    throw new Error(
      "GLOBAL roles have no scopeId; scoped roles require scopeId",
    );
});
export const UserRole = getModel("UserRole", userRoleSchema);

export const Organization = getModel(
  "Organization",
  new Schema(
    {
      name: { type: String, required: true, trim: true, maxlength: 160 },
      slug: { ...slug, required: true, unique: true },
      type: {
        type: String,
        enum: ["GYM", "CLUB", "ACADEMY", "TEAM", "COMMUNITY", "OTHER"],
        default: "GYM",
      },
      contactEmail: String,
      contactPhone: String,
      status: {
        type: String,
        enum: ["ACTIVE", "SUSPENDED"],
        default: "ACTIVE",
      },
    },
    base,
  ),
);
const organizationMemberSchema = new Schema(
  {
    organizationId: ref("Organization"),
    userId: ref("User"),
    status: { type: String, enum: ["ACTIVE", "INACTIVE"], default: "ACTIVE" },
    joinedAt: { type: Date, default: Date.now },
  },
  base,
);
organizationMemberSchema.index(
  { organizationId: 1, userId: 1 },
  { unique: true },
);
export const OrganizationMember = getModel(
  "OrganizationMember",
  organizationMemberSchema,
);

export const Event = getModel(
  "Event",
  new Schema(
    {
      name: { type: String, required: true, trim: true, maxlength: 180 },
      slug: { ...slug, required: true, unique: true },
      type: { type: String, required: true, default: "FITNESS" },
      description: { type: String, maxlength: 10000 },
      status: {
        type: String,
        enum: ["DRAFT", "PUBLISHED", "LIVE", "COMPLETED", "CANCELLED"],
        default: "DRAFT",
      },
      startAt: { type: Date, required: true },
      endAt: { type: Date, required: true },
      venue: { name: String, address: String, city: String },
      registrationStart: Date,
      registrationEnd: Date,
      createdBy: ref("User"),
    },
    base,
  ),
);
Event.schema.path("endAt").validate(function validateEndAt(value) {
  return !this.startAt || value > this.startAt;
}, "endAt must be after startAt");
Event.schema.path("registrationEnd").validate(function validateRegistrationEnd(
  value,
) {
  return !value || !this.registrationStart || value >= this.registrationStart;
}, "registrationEnd must not precede registrationStart");
const eventOrganizationSchema = new Schema(
  {
    eventId: ref("Event"),
    organizationId: ref("Organization"),
    commissionParticipantAmount: { type: Number, min: 0, default: 0 },
    commissionVisitorAmount: { type: Number, min: 0, default: 0 },
    status: {
      type: String,
      enum: ["PENDING", "APPROVED", "SUSPENDED"],
      default: "PENDING",
    },
    joinedAt: { type: Date, default: Date.now },
  },
  base,
);
eventOrganizationSchema.index(
  { eventId: 1, organizationId: 1 },
  { unique: true },
);
export const EventOrganization = getModel(
  "EventOrganization",
  eventOrganizationSchema,
);

const participantSchema = new Schema(
  {
    // The unique schema index below also serves lookups; avoid a duplicate plain index.
    userId: ref("User", true, false),
    displayName: { type: String, trim: true, maxlength: 120 },
    dateOfBirth: Date,
    gender: { type: String, enum: ["MALE", "FEMALE", "OTHER", "UNDISCLOSED"] },
    emergencyContact: { name: String, phone: String },
    profile: Schema.Types.Mixed,
  },
  base,
);
participantSchema.index({ userId: 1 }, { unique: true });
export const Participant = getModel("Participant", participantSchema);
const registrationSchema = new Schema(
  {
    eventId: ref("Event"),
    participantId: ref("Participant"),
    eventOrganizationId: ref("EventOrganization"),
    registrationNo: { type: String, required: true, unique: true },
    registeredBy: ref("User"),
    isAdminOverride: { type: Boolean, default: false },
    overrideReason: { type: String, maxlength: 1000 },
    status: {
      type: String,
      enum: ["PENDING", "CONFIRMED", "CANCELLED", "REFUNDED"],
      default: "PENDING",
    },
    registeredAt: { type: Date, default: Date.now },
  },
  base,
);
registrationSchema.index({ eventId: 1, participantId: 1 }, { unique: true });
registrationSchema.pre("validate", function validateOverride() {
  if (this.isAdminOverride && !this.overrideReason)
    throw new Error("Admin overrides require a reason");
});
export const EventRegistration = getModel(
  "EventRegistration",
  registrationSchema,
);

const competitionSchema = new Schema(
  {
    eventId: ref("Event"),
    name: { type: String, required: true, trim: true },
    slug: { ...slug, required: true },
    type: { type: String, required: true },
    rules: { type: String, maxlength: 10000 },
    votingEnabled: { type: Boolean, default: false },
    preVoteOpenAt: Date,
    preVoteCloseAt: Date,
    liveVoteOpenAt: Date,
    liveVoteCloseAt: Date,
    liveVoteMin: { type: Number, default: 0, min: 0 },
    liveVoteMax: { type: Number, default: 5, max: 5 },
    status: {
      type: String,
      enum: ["DRAFT", "OPEN", "LIVE", "CLOSED", "CANCELLED"],
      default: "DRAFT",
    },
  },
  base,
);
competitionSchema.index({ eventId: 1, slug: 1 }, { unique: true });
competitionSchema.pre("validate", function validateVotingWindows() {
  const pairs = [
    [this.preVoteOpenAt, this.preVoteCloseAt],
    [this.liveVoteOpenAt, this.liveVoteCloseAt],
  ];
  if (
    this.liveVoteMin > this.liveVoteMax ||
    pairs.some(
      ([open, close]) =>
        (open && !close) || (!open && close) || (open && close <= open),
    )
  )
    throw new Error("Invalid voting configuration");
});
export const Competition = getModel("Competition", competitionSchema);
const categorySchema = new Schema(
  {
    competitionId: ref("Competition"),
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    rules: Schema.Types.Mixed,
    sortOrder: { type: Number, default: 0 },
  },
  base,
);
categorySchema.index({ competitionId: 1, code: 1 }, { unique: true });
export const Category = getModel("Category", categorySchema);
const registrationCompetitionSchema = new Schema(
  {
    eventRegistrationId: ref("EventRegistration"),
    competitionId: ref("Competition"),
    categoryId: ref("Category", false),
    status: {
      type: String,
      enum: ["PENDING", "CONFIRMED", "CANCELLED", "REFUNDED"],
      default: "PENDING",
    },
    entryFee: { type: Number, min: 0, required: true },
    currency: {
      type: String,
      uppercase: true,
      default: "INR",
      match: /^[A-Z]{3}$/,
    },
  },
  base,
);
registrationCompetitionSchema.index(
  { eventRegistrationId: 1, competitionId: 1 },
  { unique: true },
);
export const RegistrationCompetition = getModel(
  "RegistrationCompetition",
  registrationCompetitionSchema,
);

const eventPricingSchema = new Schema(
  {
    eventId: ref("Event"),
    competitionId: ref("Competition", false),
    categoryId: ref("Category", false),
    chargeType: {
      type: String,
      enum: ["COMPETITION_ENTRY", "EVENT_REGISTRATION", "TICKET", "OTHER"],
      required: true,
    },
    amount: money,
    currency: { type: String, required: true, default: "INR", uppercase: true, match: /^[A-Z]{3}$/ },
    status: { type: String, enum: ["ACTIVE", "INACTIVE"], default: "ACTIVE" },
    effectiveFrom: { type: Date, default: Date.now },
    effectiveTo: Date,
    configuredBy: ref("User"),
  },
  base,
);
eventPricingSchema.index({ eventId: 1, chargeType: 1, competitionId: 1, categoryId: 1, status: 1, effectiveFrom: -1 });
eventPricingSchema.pre("validate", function validatePricingScope() {
  if (this.categoryId && !this.competitionId) throw new Error("Category pricing requires competition pricing scope");
  if (this.effectiveTo && this.effectiveTo <= this.effectiveFrom) throw new Error("effectiveTo must be after effectiveFrom");
});
export const EventPricing = getModel("EventPricing", eventPricingSchema);

export const Order = getModel(
  "Order",
  new Schema(
    {
      orderNo: { type: String, required: true, unique: true },
      userId: ref("User"),
      eventId: ref("Event"),
      status: {
        type: String,
        enum: [
          "PENDING",
          "PAID",
          "PARTIALLY_REFUNDED",
          "REFUNDED",
          "CANCELLED",
        ],
        default: "PENDING",
      },
      subtotal: money,
      discount: { type: Number, min: 0, default: 0 },
      total: money,
      currency: { type: String, default: "INR", uppercase: true },
      metadata: Schema.Types.Mixed,
    },
    base,
  ),
);
export const OrderItem = getModel(
  "OrderItem",
  new Schema(
    {
      orderId: ref("Order"),
      eventId: ref("Event"),
      participantId: ref("Participant", false),
      registrationCompetitionId: ref("RegistrationCompetition", false),
      type: {
        type: String,
        enum: [
          "PARTICIPANT_REGISTRATION",
          "COMPETITION_ENTRY",
          "TICKET",
          "OTHER",
        ],
        required: true,
      },
      description: { type: String, required: true },
      quantity: { type: Number, min: 1, default: 1 },
      unitAmount: money,
      totalAmount: money,
      currency: { type: String, default: "INR", uppercase: true },
      status: {
        type: String,
        enum: ["ACTIVE", "CANCELLED", "REFUNDED"],
        default: "ACTIVE",
      },
    },
    base,
  ),
);
export const Payment = getModel(
  "Payment",
  new Schema(
    {
      orderId: ref("Order"),
      provider: { type: String, required: true },
      providerPaymentId: { type: String, required: true, unique: true },
      amount: money,
      currency: { type: String, default: "INR", uppercase: true },
      status: {
        type: String,
        enum: ["PENDING", "AUTHORIZED", "CAPTURED", "FAILED", "REFUNDED"],
        default: "PENDING",
      },
      verifiedAt: Date,
      rawWebhook: { type: Schema.Types.Mixed, select: false },
    },
    base,
  ),
);
export const Refund = getModel(
  "Refund",
  new Schema(
    {
      refundNo: { type: String, required: true, unique: true },
      orderId: ref("Order"),
      orderItemId: ref("OrderItem"),
      eventId: ref("Event"),
      userId: ref("User"),
      participantId: ref("Participant", false),
      refundType: {
        type: String,
        enum: [
          "PARTICIPANT_COMPETITION_CANCELLED",
          "EVENT_CANCELLED",
          "OTHER_ADMIN_APPROVED",
        ],
        required: true,
      },
      reason: { type: String, required: true, maxlength: 2000 },
      amount: money,
      currency: { type: String, default: "INR", uppercase: true },
      status: {
        type: String,
        enum: [
          "PENDING",
          "APPROVED",
          "PROCESSING",
          "COMPLETED",
          "FAILED",
          "REVERSED",
        ],
        default: "PENDING",
      },
      initiatedBy: ref("User"),
      approvedBy: ref("User", false),
      processedAt: Date,
      providerRef: String,
      metadata: Schema.Types.Mixed,
    },
    base,
  ),
);

export const Ticket = getModel(
  "Ticket",
  new Schema(
    {
      ticketNo: { type: String, required: true, unique: true },
      qrToken: { type: String, required: true, unique: true, select: false },
      eventId: ref("Event"),
      userId: ref("User"),
      orderItemId: ref("OrderItem"),
      status: {
        type: String,
        enum: ["VALID", "USED", "CANCELLED", "REFUNDED"],
        default: "VALID",
      },
    },
    base,
  ),
);
const checkinSchema = new Schema(
  {
    // The unique schema index below also serves lookups; avoid a duplicate plain index.
    ticketId: ref("Ticket", true, false),
    eventId: ref("Event"),
    checkedInBy: ref("User", false),
    checkedInAt: { type: Date, default: Date.now },
    metadata: Schema.Types.Mixed,
  },
  base,
);
checkinSchema.index({ ticketId: 1 }, { unique: true });
export const Checkin = getModel("Checkin", checkinSchema);
const resultSchema = new Schema(
  {
    // The unique schema index below also serves lookups; avoid a duplicate plain index.
    registrationCompetitionId: ref("RegistrationCompetition", true, false),
    score: Number,
    rank: { type: Number, min: 1 },
    points: { type: Number, min: 0, default: 0 },
    performance: Schema.Types.Mixed,
    status: {
      type: String,
      enum: ["LIVE", "VERIFIED", "VOID"],
      default: "LIVE",
    },
    verifiedBy: ref("User", false),
    verifiedAt: Date,
    updatedBy: ref("User", false),
  },
  base,
);
resultSchema.index({ registrationCompetitionId: 1 }, { unique: true });
resultSchema.pre("validate", function validateVerified() {
  if (this.status === "VERIFIED" && (!this.verifiedBy || !this.verifiedAt))
    throw new Error("Verified results require verifier and timestamp");
});
export const Result = getModel("Result", resultSchema);
export const ResultAttempt = getModel(
  "ResultAttempt",
  new Schema(
    {
      resultId: ref("Result"),
      attemptNo: { type: Number, required: true, min: 1 },
      value: { type: Number, required: true },
      unit: String,
      successful: { type: Boolean, default: true },
      metadata: Schema.Types.Mixed,
    },
    base,
  ),
);
ResultAttempt.schema.index({ resultId: 1, attemptNo: 1 }, { unique: true });

const voteSchema = new Schema(
  {
    voterUserId: ref("User"),
    eventId: ref("Event"),
    competitionId: ref("Competition"),
    participantId: ref("Participant", false),
    voteType: {
      type: String,
      enum: ["PRE_EVENT_SUPPORT", "LIVE_SCORE"],
      required: true,
    },
    voteValue: { type: Number, required: true },
  },
  base,
);
voteSchema.index(
  { voterUserId: 1, competitionId: 1, participantId: 1, voteType: 1 },
  { unique: true, partialFilterExpression: { voteType: "PRE_EVENT_SUPPORT" } },
);
voteSchema.index(
  { voterUserId: 1, competitionId: 1, voteType: 1 },
  { unique: true, partialFilterExpression: { voteType: "LIVE_SCORE" } },
);
voteSchema.pre("validate", function validateVote() {
  if (
    this.voteType === "PRE_EVENT_SUPPORT" &&
    (!this.participantId || this.voteValue !== 1)
  )
    throw new Error("Support votes require a participant and value 1");
  if (
    this.voteType === "LIVE_SCORE" &&
    (this.participantId || this.voteValue < 0 || this.voteValue > 5)
  )
    throw new Error(
      "Live votes have no participant and must be between 0 and 5",
    );
});
export const Vote = getModel("Vote", voteSchema);
export const Commission = getModel(
  "Commission",
  new Schema(
    {
      eventOrganizationId: ref("EventOrganization"),
      orderId: ref("Order"),
      participantId: ref("Participant", false),
      grossAmount: money,
      commissionType: { type: String, enum: ['PARTICIPANT', 'VISITOR', 'OTHER'] },
      commissionUnitAmount: { type: Number, min: 0 },
      commissionAmount: money,
      netAmount: money,
      status: {
        type: String,
        enum: ["PENDING", "SETTLED", "REVERSED"],
        default: "PENDING",
      },
      settledAt: Date,
      reversalOf: ref("Commission", false),
    },
    base,
  ),
);
export const Media = getModel(
  "Media",
  new Schema(
    {
      eventId: ref("Event"),
      uploadedBy: ref("User"),
      type: {
        type: String,
        enum: ["IMAGE", "VIDEO", "HIGHLIGHT"],
        required: true,
      },
      url: { type: String, required: true },
      storageKey: String,
      title: String,
      visibility: {
        type: String,
        enum: ["PUBLIC", "PRIVATE"],
        default: "PUBLIC",
      },
      metadata: Schema.Types.Mixed,
    },
    base,
  ),
);
export const AuditLog = getModel(
  "AuditLog",
  new Schema(
    {
      actorUserId: ref("User"),
      entityType: { type: String, required: true },
      entityId: { type: ObjectId, required: true },
      action: { type: String, required: true },
      reason: { type: String, maxlength: 2000 },
      beforeJson: Schema.Types.Mixed,
      afterJson: Schema.Types.Mixed,
    },
    { ...base, immutable: true },
  ),
);

export const ALL_MODELS = {
  User,
  Role,
  UserRole,
  Organization,
  OrganizationMember,
  Event,
  EventOrganization,
  Participant,
  EventRegistration,
  Competition,
  Category,
  RegistrationCompetition,
  EventPricing,
  Order,
  OrderItem,
  Payment,
  Refund,
  Ticket,
  Checkin,
  Result,
  ResultAttempt,
  Vote,
  Commission,
  Media,
  AuditLog,
};
