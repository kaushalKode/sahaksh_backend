# Sahaksh League API Contract

**Base URL:** `/api/v1`  
**Format:** JSON  
**Current status:** implemented routes only.

## Conventions

- Protected endpoints require `Authorization: Bearer <JWT>`.
- All IDs in path/body fields are MongoDB ObjectIds.
- A successful create returns `201`; a successful delete returns `204` with no body.
- `OWNER` satisfies every role check. `EVENT_ADMIN` and `ORG_ADMIN` must have a matching scoped role assignment.
- Every Mongoose create/update also applies model validation (enum, required, date, numeric, unique-index constraints). Duplicate records return `409`.

### Standard error envelope

```json
{ "message": "Human-readable error", "details": {} }
```

| Status | Meaning |
|---|---|
| 401 | Missing, invalid, expired JWT, or inactive account |
| 403 | Authenticated but lacks the required scoped role/ownership |
| 404 | Route or referenced record not found |
| 409 | Duplicate unique record/index |
| 422 | Request/business-rule/model validation failure |
| 500 | Unhandled server error |

Unless a row lists another response, its error responses are the standard errors above plus the specified `404`, `403`, or `422` cases.

## Request body resource schemas

These definitions are referenced by the endpoint tables. Fields not accepted by a route are ignored only where the table says so; otherwise they are passed to the model and subject to its validation.

| Resource | Required fields | Optional / constrained fields |
|---|---|---|
| `Organization` | `name`, `slug` | `type`: `GYM`, `CLUB`, `ACADEMY`, `TEAM`, `COMMUNITY`, `OTHER`; `contactEmail`, `contactPhone`; `status`: `ACTIVE` or `SUSPENDED` |
| `Event` | `name`, `slug`, `startAt`, `endAt` | `type` (default `FITNESS`), `description`, `venue`, `registrationStart`, `registrationEnd`, `status`: `DRAFT`, `PUBLISHED`, `LIVE`, `COMPLETED`, `CANCELLED` |
| `Competition` | `name`, `slug`, `type` | `rules`, `votingEnabled`, pre/live open/close times, `liveVoteMin`/`liveVoteMax`, `status`: `DRAFT`, `OPEN`, `LIVE`, `CLOSED`, `CANCELLED` |
| `Category` | `competitionId`, `name`, `code` | `rules`, `sortOrder` |
| `Participant` | none (user is inferred for non-owner) | `displayName`, `dateOfBirth`, `gender`: `MALE`, `FEMALE`, `OTHER`, `UNDISCLOSED`, `emergencyContact`, `profile`; owner may set `userId` |
| `Payment` | `orderId`, `provider`, `providerPaymentId`, `amount` | `currency` (default `INR`), `metadata` |
| `Commission` | `eventOrganizationId`, `orderId`, `grossAmount`, `commissionType`, `commissionUnitAmount`, `commissionAmount`, `netAmount` | Optional `participantId`; `commissionType`: `PARTICIPANT`, `VISITOR`, `OTHER`; `status`: `PENDING`, `SETTLED`, `REVERSED`; `settledAt`. Commissions are fixed amounts, never percentages. |
| `Result` | `registrationCompetitionId` | `score`, `rank` (minimum 1), `points` (minimum 0), `performance`, `status`: `LIVE`, `VERIFIED`, `VOID` |

## Health

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| GET | `/health` | None | None | Health probe only | `200 {"status":"ok"}` | `500` |

## Authentication and current user

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/auth/register` | None | Body: `name`, `password`, and at least one of `email`, `phone`; optional `role` (`PARTICIPANT` or `VISITOR`, default `VISITOR`) | Password at least 8 chars; only self-service participant/visitor roles; seeded role must exist. Participant signup creates a participant profile. | `201 {user:{id,name,email},token}` | `422` missing/invalid input; `409` duplicate contact; `503` roles not seeded |
| POST | `/auth/login` | None | Body: `password` plus `email` or `phone` | User must exist, password must match, status must be `ACTIVE`. Email is normalized to lowercase. | `200 {user:{id,name,email},token}` | `401` invalid credentials; `403` inactive account |
| GET | `/auth/me` | JWT; any active user | None | Returns roles, active organization memberships, event scope IDs, and optional participant profile for token owner. | `200 {user,roles,organizations,assignedEventIds,participant}` | `401` |
| POST | `/auth/logout` | JWT; any active user | None | Increments the account token version, invalidating the current JWT and all earlier tokens for that account; client must also discard it. | `204` | `401` |
| PATCH | `/users/me` | JWT; any active user | Body: optional `name`, `phone` (all other fields ignored) | User-profile fields only; Mongoose validation and unique phone constraint apply. | `200 {id,name,email,phone}` | `401`, `409`, `422` |

## Platform bootstrap and administration

| Method / command | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| CLI | `npm run bootstrap:owner` | Server environment only | Requires `OWNER_NAME`, `OWNER_EMAIL`, `OWNER_PASSWORD` (12+ chars); optional `OWNER_PHONE` | Not an HTTP endpoint. Fails when any global Owner already exists or email is taken. Creates one global Owner and role assignment. | Console confirmation | Process exits with error |
| POST | `/events/:eventId/admins` | JWT; `OWNER` | Path: `eventId`; body: `userId` | Event and active user must exist; creates or returns the idempotent event-scoped `EVENT_ADMIN` assignment; audit logged. | `201 UserRole` | `403`, `404`, `409`, `503` |

## Organizations and members

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/organizations` | JWT; `OWNER`, or scoped `EVENT_ADMIN` for the supplied event | Body: `eventId`, `orgAdminUserId`, `name`, `slug`; optional organization fields | Creates the organization, a **PENDING** EventOrganization association, an explicit scoped `ORG_ADMIN` role for the designated active user, and an active OrganizationMember record. Event Admin must designate a separate active user and cannot create members for the new organization. Owner sets fixed commission amounts and approves the association separately. | `201 {organization,eventOrganization,orgAdminAssignment,membership}` | `403`, `404`, `409`, `422`, `503` |
| GET | `/organizations` | JWT | None | Owner receives all organizations. Other users receive only active memberships. | `200 Organization[]` | `401` |
| GET | `/organizations/:organizationId` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId` | Scope must match organization. | `200 Organization` | `403`, `404` |
| PATCH | `/organizations/:organizationId` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId`; body: organization fields | Scope must match; schema validation applies. | `200 Organization` | `403`, `404`, `409`, `422` |
| POST | `/organizations/:organizationId/members` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId`; body: `userId` | User must exist; one membership per organization/user. | `201 OrganizationMember` | `403`, `404`, `409` |
| GET | `/organizations/:organizationId/members` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId` | Includes member user `name`, `email`, `phone`, `status`. | `200 OrganizationMember[]` | `403` |
| PATCH | `/organizations/:organizationId/members/:memberId` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId`, `memberId`; body: `status` | Member must belong to the organization; status enum applies. | `200 OrganizationMember` | `403`, `404`, `422` |
| GET | `/organizations/:organizationId/events` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId` | Returns event-organization records populated with events. | `200 EventOrganization[]` | `403` |
| GET | `/organizations/:organizationId/participants` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId` | Returns registrations linked to the organization's event memberships. | `200 EventRegistration[]` | `403` |
| GET | `/organizations/:organizationId/commissions` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId` | Returns commission ledger entries across organization events. | `200 Commission[]` | `403` |
| GET | `/organizations/:organizationId/analytics` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId` | Aggregates participant registrations, competition entries, total commission, and settled commission. | `200 {participants,competitionEntries,commission,settledCommission}` | `403` |
| POST | `/organizations/:organizationId/users` | JWT; `OWNER` or scoped `ORG_ADMIN` | Path: `organizationId`; body: `name`, `password`, `role` (`PARTICIPANT`/`VISITOR`), and email or phone | Creates an active account, global participant/visitor role, and active `OrganizationMember`. Participant role also creates a participant profile. It cannot create an Owner or Org Admin, preventing privilege escalation. Audit logged. | `201 {user,membership,participant}` | `403`, `404`, `409`, `422`, `503` |
| GET | `/organizations/:organizationId/events/:eventId/competitions` | JWT; scoped `ORG_ADMIN` or `OWNER` | Path: `organizationId`, `eventId` | Organization must be approved for the event. Returns non-cancelled competitions for the Org Admin selector. | `200 Competition[]` | `403`, `422` |
| POST | `/organizations/:organizationId/event-registrations` | JWT; scoped `ORG_ADMIN` or `OWNER` | Path: `organizationId`; body: `eventId`, `participantId`, `competitionEntries` (non-empty `{competitionId, categoryId?}` array) | Transactional organization workflow on replica-set MongoDB; standalone development MongoDB uses compensating cleanup if a later create fails. Org Admin scope, active participant membership, approved event-organization association, open registration window, and event ownership of every competition/category are required. A participant has one registration/gym per event but may register for multiple events. First selected competition snapshots active `EVENT_REGISTRATION` price; subsequent entries snapshot active `COMPETITION_ENTRY` price. Client prices are ignored. | `201 {registration,competitionEntries}` | `403`, `404`, `409`, `422` |

## Event and competition configuration

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/events` | JWT; `OWNER` | Body: event schema (`name`, `slug`, `startAt`, `endAt`, etc.) | `createdBy` is token user; unique slug; end must follow start; registration dates must be ordered. | `201 Event` | `403`, `409`, `422` |
| GET | `/events` | JWT | None | Owner receives all; non-owner receives only events explicitly assigned in event-scoped roles. | `200 Event[]` | `401` |
| GET | `/events/:eventId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Scope must match. | `200 Event` | `403`, `404` |
| PATCH | `/events/:eventId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId`; body: event fields | Scope must match; event validations apply. | `200 Event` | `403`, `404`, `409`, `422` |
| POST | `/events/:eventId/organizations` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId`; body: `organizationId`, optional `status` | Organization must exist; one event/organization association. Defaults to `PENDING`; an Event Admin cannot set financial commission terms. | `201 EventOrganization` | `403`, `404`, `409`, `422` |
| PATCH | `/events/:eventId/organizations/:eventOrganizationId/commission-config` | JWT; `OWNER` | Path: IDs; body: one or more of `commissionParticipantAmount`, `commissionVisitorAmount`, `status` | Fixed non-negative amounts only. Configure ₹150 participant and ₹100 visitor as required, then set `status` to `APPROVED` before registrations are allowed. Existing commission ledger entries retain their stored amount. | `200 EventOrganization` | `403`, `404`, `422` |
| GET | `/events/:eventId/organizations` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns associations populated with organizations. | `200 EventOrganization[]` | `403` |
| POST | `/events/:eventId/competitions` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId`; body: competition schema | Event ID is forced from path; unique event/slug; voting windows must be complete and ordered; live range is 0–5. | `201 Competition` | `403`, `409`, `422` |
| GET | `/events/:eventId/competitions` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns all event competitions. | `200 Competition[]` | `403` |
| GET | `/competitions/:competitionId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `competitionId` | Caller must manage competition's event. | `200 Competition` | `403`, `404` |
| PATCH | `/competitions/:competitionId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `competitionId`; body: competition fields | Caller must manage event; schema/window validation applies. | `200 Competition` | `403`, `404`, `409`, `422` |
| DELETE | `/competitions/:competitionId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `competitionId` | Deletes the competition only; dependent-data cleanup is not performed by this route. | `204` | `403`, `404` |
| POST | `/events/:eventId/categories` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId`; body: `competitionId`, `name`, `code`; optional `rules`, `sortOrder` | Competition must belong to event; unique competition/code. | `201 Category` | `403`, `404`, `409`, `422` |
| GET | `/events/:eventId/categories` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns categories of all event competitions. | `200 Category[]` | `403` |
| PATCH | `/categories/:categoryId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `categoryId`; body: category fields | Caller must manage the category's competition event. | `200 Category` | `403`, `404`, `409`, `422` |
| DELETE | `/categories/:categoryId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `categoryId` | Caller must manage the category's competition event. | `204` | `403`, `404` |

## Event operations and dashboards

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| GET | `/events/:eventId/registrations` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns registrations with participant and event organization data. | `200 EventRegistration[]` | `403` |
| GET | `/events/:eventId/orders` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns all orders for event. | `200 Order[]` | `403` |
| GET | `/events/:eventId/payments` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Finds payments through event orders. | `200 Payment[]` | `403` |
| GET | `/events/:eventId/refunds` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns event refunds. | `200 Refund[]` | `403` |
| GET | `/events/:eventId/commissions` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns commissions through event organizations. | `200 Commission[]` | `403` |
| GET | `/events/:eventId/analytics` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Calculates organizations, registrations, competitions, paid orders, paid revenue, completed refunds, supports, live votes. | `200 {organizations,registrations,competitions,paidOrders,revenue,refunds,preEventSupports,liveVotes}` | `403`, `404` |

## Event pricing

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| GET | `/events/:eventId/pricing` | JWT; any active user (active prices), manager (all versions) | Path: `eventId` | Participants receive only currently active/effective prices. Owner/Event Admin receive all pricing history. | `200 EventPricing[]` | `401`, `403` |
| POST | `/events/:eventId/pricing` | JWT; `OWNER` | Path: `eventId`; body: `chargeType`, `amount`, `currency`; optional `competitionId`, `categoryId`, `effectiveFrom`, `effectiveTo` | Owner is the sole pricing authority. Competition/category must belong to event. Replaces the current price at the same scope while retaining historical records. Configure event-level `EVENT_REGISTRATION` as ₹499 (includes first competition), `COMPETITION_ENTRY` as ₹199 (additional competitions), and `TICKET` as ₹299; a competition/category scope may override its event-level price. Existing entry/order snapshots are unchanged. | `201 EventPricing` | `403`, `404`, `422` |

## Participant and registration lifecycle

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/participants` | JWT; self or `OWNER` | Body: participant fields; `OWNER` may provide `userId` | Exactly one participant profile per user. Non-owner's `userId` is ignored and set to token user. | `201 Participant` | `401`, `409`, `422` |
| GET | `/participants/:participantId` | JWT; participant owner or `OWNER` | Path: `participantId` | Private participant profile. | `200 Participant` | `403`, `404` |
| PATCH | `/participants/:participantId` | JWT; participant owner or `OWNER` | Path: `participantId`; body: participant fields | Private participant profile; schema validation applies. | `200 Participant` | `403`, `404`, `422` |
| GET | `/participants/:participantId/events` | JWT; participant owner or `OWNER` | Path: `participantId` | Returns event registrations populated with event. | `200 EventRegistration[]` | `403`, `404` |
| GET | `/participants/:participantId/competitions` | JWT; participant owner or `OWNER` | Path: `participantId` | Returns competition entries populated with competition/category. | `200 RegistrationCompetition[]` | `403`, `404` |
| GET | `/participants/:participantId/results` | JWT; participant owner or `OWNER` | Path: `participantId` | Returns results for participant entries. | `200 Result[]` | `403`, `404` |
| POST | `/events/:eventId/registrations` | JWT; participant profile owner | Path: `eventId`; body: `eventOrganizationId` | Normal window must be configured, open, and before event start. Organization must be approved for event. Unique `(eventId,participantId)` enforces one gym per event. | `201 EventRegistration` | `404` event/profile; `409` duplicate; `422` closed registration/unapproved organization |
| POST | `/events/:eventId/registrations/admin-override` | JWT; scoped `EVENT_ADMIN` only | Path: `eventId`; body: `participantId`, `eventOrganizationId`, `overrideReason` | Overrides normal window; override reason required; creates audit log. Owner alone does not satisfy this endpoint's explicit Event Admin check. | `201 EventRegistration` | `403`, `404`, `409`, `422` |
| GET | `/events/:eventId/registrations/:registrationId` | JWT; registration owner, scoped `EVENT_ADMIN`, or `OWNER` | Path: `eventId`, `registrationId` | Registration must belong to event. | `200 EventRegistration` | `403`, `404` |
| PATCH | `/events/:eventId/registrations/:registrationId` | JWT; scoped `EVENT_ADMIN` or `OWNER` | Path: IDs; body: only `status`, `eventOrganizationId` are accepted | Other body properties are ignored; Mongoose enum/reference rules apply. | `200 EventRegistration` | `403`, `404`, `422` |
| POST | `/events/:eventId/registrations/:registrationId/competitions` | JWT; registration owner, scoped `EVENT_ADMIN`, or `OWNER` | Path: IDs; body: `competitionId`, optional `categoryId` | Competition/category must belong to event; one entry per registration/competition. The first entry resolves `EVENT_REGISTRATION` pricing; later entries resolve `COMPETITION_ENTRY` pricing. The server snapshots `entryFee`/`currency`; client price fields are ignored. | `201 RegistrationCompetition` | `403`, `404`, `409`, `422` |
| GET | `/events/:eventId/registrations/:registrationId/competitions` | JWT; registration owner, scoped `EVENT_ADMIN`, or `OWNER` | Path: IDs | Lists populated competition/category entries. | `200 RegistrationCompetition[]` | `403`, `404` |
| DELETE | `/events/:eventId/registrations/:registrationId/competitions/:registrationCompetitionId` | JWT; registration owner, scoped `EVENT_ADMIN`, or `OWNER` | Path: IDs | Entry must belong to registration and must not be `CONFIRMED`; confirmed entries use refund workflow. | `204` | `403`, `404`, `422` |

## Results and leaderboards

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/results` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Body: `registrationCompetitionId`, optional `score`, `rank`, `points`, `performance`, `status` | Entry must exist and determine event scope. Result is unique per competition entry; verified status requires verifier/timestamp (set by verify route). | `201 Result` | `403`, `404`, `409`, `422` |
| POST | `/results/:resultId/verify` | JWT; explicitly scoped `EVENT_ADMIN` | Path: `resultId` | Marks result `VERIFIED`, sets verifier/timestamp/update actor. An `OWNER` without that explicit event-admin assignment is rejected. | `200 Result` | `403`, `404`, `422` |
| PATCH | `/results/:resultId/verified-edit` | JWT; explicitly scoped `EVENT_ADMIN` | Path: `resultId`; body: required `reason`; optional `score`, `rank`, `points`, `performance` | Only `VERIFIED` result; reason mandatory; writes audit log containing before/after state. An Owner alone cannot edit it. | `200 Result` | `403`, `404`, `422` |
| GET | `/competitions/:competitionId/registrations` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `competitionId` | Caller must manage competition event; returns entries with registration/participant/category. | `200 RegistrationCompetition[]` | `403`, `404` |
| GET | `/competitions/:competitionId/results` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `competitionId` | Returns all entry results. | `200 Result[]` | `403`, `404` |
| GET | `/competitions/:competitionId/leaderboard` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `competitionId` | Excludes `VOID`; ordered rank ascending then score descending. | `200 Result[]` | `403`, `404` |

## Voting

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/events/:eventId/competitions/:competitionId/support` | JWT; `VISITOR` | Path: IDs; body: `participantId` | Competition must belong to event, enable voting, and be in pre-vote window. One support per visitor/competition/participant. Value is always `1`. | `201 Vote` | `403`, `404`, `409`, `422` voting disabled/window closed |
| POST | `/events/:eventId/competitions/:competitionId/live-vote` | JWT; `VISITOR` | Path: IDs; body: `voteValue` | Competition must belong to event, enable voting, and be in live window. Score must be within configured `liveVoteMin`/`liveVoteMax` (normally 0–5). One live score per visitor/competition; no participant is attached. | `201 Vote` | `403`, `404`, `409`, `422` |
| GET | `/competitions/:competitionId/votes` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `competitionId` | Returns separate support counts per participant and live-score average/count; never combines metrics. | `200 {supports,liveAudienceScores}` | `403`, `404` |

## Commerce, payments, commissions, and refunds

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/orders` | JWT; participant entry owner, scoped `ORG_ADMIN`, or `OWNER` | Body: `eventId`, non-empty `registrationCompetitionIds` | Entries must all exist, belong to `eventId`, have `status: "PENDING"`, and not already belong to a `PAID` order. Caller must own the participant profiles, manage their organizations (`ORG_ADMIN`), or be `OWNER`. Price is calculated from persisted `entryFee`; client cannot provide totals. | `201 {order,items}` | `403`, `409` already paid, `422` invalid/non-pending entries |
| POST | `/orders/tickets` | JWT; any active user (or `OWNER` / scoped `EVENT_ADMIN` / `ORG_ADMIN` with `visitorUserId`) | Body: `eventId`; optional `quantity` (integer `1`–`20`, default `1`), `eventOrganizationId`, `visitorUserId` | Event must exist and not be `CANCELLED`. Resolves active server-side `TICKET` pricing; creates `quantity` separate `OrderItem` rows (`type: "TICKET"`, `quantity: 1`) so each ticket maps 1:1. Attributes `eventOrganizationId` if passed (must be `APPROVED` for event) or auto-resolves from the holder's active `OrganizationMember` approved for the event. | `201 {order,items}` | `403`, `404`, `422` |
| GET | `/orders/me` | JWT; any active user | None | Lists orders created by the token user, newest first, including items (with ticket summary, `qrToken` hidden) and payments. | `200 Order[]` | `401` |
| GET | `/orders/:orderId` | JWT; order owner, scoped `ORG_ADMIN`, scoped `EVENT_ADMIN`, or `OWNER` | Path: `orderId` | Returns order details including items (with ticket summary, `qrToken` hidden), payments, and refunds. | `200 Order` | `403`, `404` |
| POST | `/payments/checkout` | JWT; order owner, scoped `ORG_ADMIN`, or `OWNER` | Body: `orderId` | Order must be `PENDING`. Uses configured `PAYMENT_PROVIDER` (`MOCK` requires `ENABLE_MOCK_PAYMENTS=true` and non-production) to create a `PENDING` `Payment` session (`providerOrderId`, `providerPaymentId`, `mode: "SIMULATED"`). | `201 {payment,checkout}` | `403`, `404`, `422`, `501` |
| POST | `/payments/mock/simulate` | JWT; order owner, scoped `ORG_ADMIN`, or `OWNER`; development only | Body: `orderId` or `providerPaymentId`; optional `outcome` (`"CAPTURED"` or `"FAILED"`, default `"CAPTURED"`), `failureReason` | Available only when `ENABLE_MOCK_PAYMENTS=true` and `NODE_ENV !== "production"`. If `FAILED`, marks `Payment` as `FAILED` and keeps order `PENDING` for retry (`200`). If `CAPTURED`, captures payment transactionally, confirms participant entries/registrations or auto-issues `TICKET`s, records `PARTICIPANT` or `VISITOR` commission, and marks order `PAID` (`201`). | `201 {payment,tickets,mode:"MOCK"}` or `200 {payment,orderStatus:"PENDING",mode:"MOCK"}` | `403`, `404`, `409`, `422` |
| POST | `/payments/record` | JWT; `OWNER` | Body: payment schema: `orderId`, `provider`, `providerPaymentId`, `amount`, optional `currency`, `metadata` | Forces payment to `CAPTURED`, sets `verifiedAt`, and marks order `PAID`. Confirms participant entries/registrations or auto-issues visitor `TICKET`s, and records `PARTICIPANT` or `VISITOR` commissions. Temporary owner-only internal endpoint; no public gateway trust. | `201 Payment` | `403`, `404`, `409`, `422` |
| POST | `/payments/mock` | JWT; order owner, scoped `ORG_ADMIN`, or `OWNER`; development only | Body: `orderId`; optional `providerPaymentId`, `outcome` (`"CAPTURED"` or `"FAILED"`, default `"CAPTURED"`), `failureReason` | Available only when `ENABLE_MOCK_PAYMENTS=true` and never in production. One-step shortcut running the same capture/failure, entry-confirmation, auto-ticket-issuance, and commission workflow as `/payments/mock/simulate`. No amount is accepted from the client. | `201 {payment,tickets,mode:"MOCK"}` or `200 {payment,orderStatus:"PENDING",mode:"MOCK"}` | `403`, `404` disabled/not found, `409`, `422` non-pending order |
| POST | `/refunds` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Body: `orderId`, `orderItemId`, `refundType`, `reason`, `amount` | Order cannot be `PENDING` or `CANCELLED`. Item must belong to order; amount cannot exceed item total. Ticket refunds only for `EVENT_CANCELLED`; event/competition must actually be cancelled for that type. | `201 Refund` | `403`, `404`, `422` |
| POST | `/refunds/:refundId/process` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `refundId`; body: optional `providerRef` | Marks refund `COMPLETED` and item `REFUNDED`. For `TICKET` items, marks the ticket `REFUNDED` and reverses `VISITOR` commission if no active ticket items remain on the order. For `COMPETITION_ENTRY` items, marks entry/registration `REFUNDED` and reverses `PARTICIPANT` commission if no active entries remain for the participant in the event. Updates order status to `PARTIALLY_REFUNDED` or `REFUNDED`, and writes audit log. | `200 Refund` | `403`, `404`, `422` |

## Public APIs

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| GET | `/public/events/:slug` | None | Path: `slug` | Event must have status `PUBLISHED`, `LIVE`, or `COMPLETED`. | `200 Event` | `404` |
| GET | `/public/events/:slug/leaderboard` | None | Path: `slug` | Finds event entries/results, excludes void results, and returns pre-event supports separately from live-score averages. Current implementation resolves any matching event status. | `200 {results,entries,preEventSupports,liveAudienceScores}` | `404` |

## Tickets and check-in

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/tickets` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Body: `orderItemId` | Manual fallback (tickets are auto-issued when a `TICKET` order payment is captured). Item must be a `TICKET`, its order must be `PAID`, and exactly one ticket may exist for that item. QR token is generated server-side and omitted from this response. | `201 Ticket` | `403`, `404`, `409`, `422` |
| GET | `/tickets/me` | JWT; any active user | None | Returns all tickets belonging to the token user with basic event summary; `qrToken` is hidden. | `200 Ticket[]` | `401` |
| GET | `/tickets/:ticketId` | JWT; ticket owner, `OWNER`, or scoped `EVENT_ADMIN` | Path: `ticketId` | Normal response never exposes QR token. | `200 Ticket` | `403`, `404` |
| GET | `/tickets/:ticketId/qr` | JWT; ticket owner, `OWNER`, or scoped `EVENT_ADMIN` | Path: `ticketId` | Returns QR token only to authorized holder/manager. | `200 {ticketId,ticketNo,qrToken,status}` | `403`, `404` |
| POST | `/tickets/:ticketId/checkin` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `ticketId`; optional body `metadata` | Ticket must be `VALID` and not previously checked in. Creates immutable check-in and changes ticket to `USED`. | `201 Checkin` | `403`, `404`, `409`, `422` |
| GET | `/events/:eventId/tickets` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns event tickets; QR tokens remain hidden. | `200 Ticket[]` | `403` |
| GET | `/events/:eventId/checkins` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId` | Returns check-ins populated with ticket and staff fields. | `200 Checkin[]` | `403` |
| POST | `/events/:eventId/checkins` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId`; body: `ticketId`, optional `metadata` | Ticket must belong to event, be valid, and be unchecked. | `201 Checkin` | `403`, `404`, `409`, `422` |
| POST | `/events/:eventId/checkins/scan` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId`; body: `qrToken`, optional `metadata` | QR token is resolved only within event, then uses same valid/unchecked check-in rules. | `201 Checkin` | `403`, `404`, `409`, `422` |

## Media

| Method | Endpoint | Auth / role | Request params & body | Validation / business rules | Success response | Errors |
|---|---|---|---|---|---|---|
| POST | `/media` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Body: `eventId`, `type`, `url`; optional `storageKey`, `title`, `visibility`, `metadata` | `type` is `IMAGE`, `VIDEO`, or `HIGHLIGHT`; visibility is `PUBLIC` or `PRIVATE`; uploader is token user. | `201 Media` | `403`, `422` |
| POST | `/events/:eventId/media` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `eventId`; body: `type`, `url`; optional media fields | Event ID is forced from path; same media validation. | `201 Media` | `403`, `422` |
| GET | `/events/:eventId/media` | None | Path: `eventId` | Public feed: returns only `PUBLIC` media, newest first; an event with no public media returns `[]`. | `200 Media[]` | `500` |
| PATCH | `/media/:mediaId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `mediaId`; body: any media fields except event/uploader | Caller must manage media event; model validation applies. | `200 Media` | `403`, `404`, `422` |
| DELETE | `/media/:mediaId` | JWT; `OWNER` or scoped `EVENT_ADMIN` | Path: `mediaId` | Deletes database media record; object-storage deletion is outside current implementation. | `204` | `403`, `404` |
