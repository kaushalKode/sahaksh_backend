# Sahaksh League Backend — Implemented Features

Status: 27 November 2026.

This document describes functionality currently implemented in the backend. It distinguishes working features from capabilities intentionally left for later integration.

## 1. Platform setup and security

- Node.js, Express, MongoDB, and Mongoose backend structure.
- Environment validation for MongoDB and JWT configuration.
- Helmet security headers, CORS allowlist support, request logging, and API/auth rate limiting.
- Standard JSON error envelope with appropriate `401`, `403`, `404`, `409`, `422`, and `500` responses.
- Mongoose schema validation, unique indexes, and duplicate-record handling.
- Audit-log records for sensitive administration and registration actions.

## 2. Authentication and account lifecycle

- Email or phone/password registration for participant and visitor accounts.
- JWT authentication with issuer, audience, and HS256 algorithm validation.
- Login, logout, current-user (`/auth/me`), and self-profile update APIs.
- Token-version logout revocation: logging out invalidates prior tokens for that account.
- One-time Owner bootstrap command: `npm run bootstrap:owner`.
- Owner account cannot be created through public self-registration.

## 3. Roles and scoped authorization

- Global roles: `OWNER`, `PARTICIPANT`, and `VISITOR`.
- Event-scoped `EVENT_ADMIN` role.
- Organization-scoped `ORG_ADMIN` role.
- Owner assignment of an existing active user as Event Admin for a selected event.
- Authorization checks on event, organization, registration, ticket, payment, media, result, and vote operations.

## 4. Organization and membership management

- Owner or scoped Event Admin can create an organization for an event.
- Organization creation automatically creates:
  - the organization record;
  - a pending event-organization association;
  - a scoped `ORG_ADMIN` role assignment for the nominated user; and
  - an active organization membership for that Org Admin.
- Event Admins cannot make themselves the Org Admin for the organization they create.
- Owner or Org Admin can manage organization members.
- Org Admin can create participant or visitor accounts for their organization.
- Participant accounts receive a Participant profile automatically.
- Organization lists, event associations, participants, commission ledger, and organization analytics APIs.

## 5. Event and competition management

- Owner event creation.
- Owner/Event Admin event list, detail, and edit APIs.
- Competition create, list, edit, and delete APIs scoped to an event.
- Category create, list, edit, and delete APIs scoped through an event competition.
- Event organization attachment and approval workflow.
- Owner-only fixed commission configuration per event organization.
- Registration date-window validation and event lifecycle statuses.

## 6. Owner-controlled pricing

- Owner-only event pricing configuration with effective dates and historical versions.
- Event-level, competition-level, and category-level price scopes.
- Supported price types:
  - `EVENT_REGISTRATION` — first participant competition entry;
  - `COMPETITION_ENTRY` — additional participant competition entry;
  - `TICKET` — visitor ticket price;
  - `OTHER` — future extensibility.
- Pricing resolver selects category, then competition, then event-level active pricing.
- Client-provided entry fees are not trusted.
- Entry fees and order-item amounts are stored as historical snapshots, so later price changes do not alter existing transactions.

## 7. Participant registration and competition entry

- Participant self-registration for an event.
- Explicit Event Admin registration override with mandatory reason and audit log.
- Participant registration update/read APIs for authorized participants, Event Admins, and Owner.
- Participant competition-entry create, list, and pending-entry removal APIs.
- First competition entry resolves `EVENT_REGISTRATION` pricing; subsequent entries resolve `COMPETITION_ENTRY` pricing.
- One participant can register for multiple events.
- Unique `(eventId, participantId)` registration rule ensures one organization/gym per participant per event.

## 8. Org Admin participant registration workflow

- Org Admin competition selector endpoint for approved event-organization associations.
- Single organization registration endpoint:
  - `POST /organizations/:organizationId/event-registrations`
- Validates:
  - caller is Owner or scoped Org Admin;
  - participant belongs to the organization;
  - organization is approved for the event;
  - registration window is open;
  - selected competitions and categories belong to the event;
  - duplicate competition entries are rejected;
  - price is resolved only by the server.
- Uses a MongoDB transaction on replica set deployments.
- Uses compensating cleanup on local standalone MongoDB, where transactions are unavailable.

## 9. Orders, payments, commissions, and refunds

- Participant order creation from pending competition entries.
- Order totals are calculated from stored entry-fee snapshots, never client totals.
- Owner-only internal payment recording endpoint, ready to be replaced by a signed gateway webhook.
- Development-only mock payment capture endpoint:
  - `POST /payments/mock`
  - enabled only by `ENABLE_MOCK_PAYMENTS=true`;
  - always disabled in production;
  - uses the same order confirmation and commission logic as a real payment capture.
- Successful payment confirms competition entries and event registrations.
- Fixed commission model per event organization:
  - participant commission amount;
  - visitor commission amount;
  - no percentage-based commission model.
- One participant commission is created per participant/event organization, regardless of the number of competition entries.
- Refund request and processing APIs with event/competition cancellation validation.
- Commission reversal when a participant has no remaining active competition entries for that event.

## 10. Tickets and check-in

- Ticket issuance from a paid `TICKET` order item.
- Server-generated ticket number and QR token.
- Authorized ticket retrieval and owner/manager-only QR-token retrieval.
- Manual ticket check-in and QR scan check-in.
- One check-in per ticket enforced by data model.
- Event Admin/Owner event ticket and check-in lists.

## 11. Results, leaderboards, and voting

- Result creation and management for competition entries.
- Explicit Event Admin verification and verified-result editing with audit records.
- Competition registrations, results, and internal leaderboard APIs.
- Separate pre-event participant support and live audience-score workflows.
- Voting time windows, voting-enabled checks, vote range checks, and one-vote uniqueness rules.
- Support voting requires the participant to be registered in the event and selected for that competition.

## 12. Media and public experience

- Event media create, edit, delete, and public/private visibility controls.
- Public event details endpoint.
- Public leaderboard endpoint.
- Public media feed.
- Public routes hide draft and cancelled event data where applicable.

## 13. Documentation and verification

- Full endpoint contract: `docs/API_CONTRACT.md`.
- Security/business-rule audit: `docs/API_AUDIT.md`.
- Environment example: `.env.example`.
- Schema validation tests runnable with `npm test`.

## Not implemented yet

- Live payment-gateway integration and signed webhooks.
- Visitor ticket checkout/order creation and automatic visitor-commission attribution. Owner can already configure ticket price and visitor commission, but no visitor purchase flow currently creates the corresponding ticket order.
- Automated ticket issuance immediately after payment.
- Full finance, gym, participant, and event analytics dashboards/export.
- Live event dashboard and real-time leaderboard transport.
- Object-storage upload/deletion integration for media.
