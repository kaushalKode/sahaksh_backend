# Sahaksh League backend

Modular Express/Mongoose backend for fitness-event management. The initial implementation establishes the API foundation, all core MongoDB models, authentication, participant registration rules, and visitor voting.

## Setup

1. Copy `.env.example` to `.env` and set `MONGODB_URI` and `JWT_SECRET`.
2. Run `npm run seed:roles` once after MongoDB is available.
3. Run `npm run dev`.

`GET /api/v1/health` verifies the API process.

## Implemented rules

- `event_registrations` has a unique `(eventId, participantId)` index, giving one gym attribution per participant per event.
- Late or out-of-window registration requires the assigned `EVENT_ADMIN`, an override reason, and is recorded on the registration.
- Pre-event supports and live audience scores are distinct vote records with distinct partial unique indexes.
- Votes are checked server-side for visitor role, vote window, configured score range, and uniqueness.
- Refunds are dedicated records; payments are not mutated to represent refunds.
- Result status supports `LIVE`, `VERIFIED`, and `VOID`; audit logs support sensitive changes.

## Main API groups

- `/api/v1/auth` — registration and JWT login
- `/api/v1/organizations`, `/api/v1/events` — owner/event-admin setup
- `/api/v1/events/:eventId/registrations` — participant and admin-override registration, plus competition entries
- `/api/v1/events/:eventId/competitions` — competition creation and voting
- `/api/v1/results` — live results, verification, and audited verified edits
- `/api/v1/orders`, `/api/v1/payments/record`, `/api/v1/refunds`, `/api/v1/commissions` — commerce operations
- `/api/v1/public/events/:slug` and `/leaderboard` — public event and separate-vote leaderboard data

## Management read APIs

The core dashboard/read layer is available for authenticated, appropriately scoped users:

- `GET /api/v1/auth/me`, `POST /api/v1/auth/logout`, `PATCH /api/v1/users/me`
- Organization lists, details, updates, membership management, event/participant/commission/analytics reads
- Event lists, details, organizations, competitions, registrations, orders, payments, refunds, commissions, and analytics
- Participant profiles plus event, competition, and result reads
- Competition details, updates/deletion, registrations, results, vote summaries, and leaderboards
- Category creation, listing, update, and deletion
- Registration detail/update, competition-entry list, and removable unconfirmed entries
