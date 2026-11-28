# API Audit Against Finalized Business Rules

Audit date: 2026-11-26.

| Rule | Finding | Resolution |
|---|---|---|
| One participant, one gym per event | Enforced by the `EventRegistration` unique `(eventId, participantId)` index and registration lookup. | Confirmed. |
| Late registration is **only** Event Admin | Generic role helper grants Owner implicit access, which would have allowed an Owner through the previous Event Admin check. | Fixed: admin override now requires an explicit event-scoped `EVENT_ADMIN` assignment and reason/audit record. |
| Verified results can be changed **only** Event Admin | Owner previously passed the generic authorization helper. | Fixed: verified edit now requires an explicit event-scoped `EVENT_ADMIN` assignment and writes an audit record. |
| Participant refunds | A participant competition item could previously use `OTHER_ADMIN_APPROVED`. | Fixed: competition entries permit only competition-cancelled or event-cancelled refunds; cancelled-competition refunds confirm the competition status. |
| Commission model and refunds | Commissions were percentage-based and the manual commission endpoint could create inconsistent ledger records. | Fixed: each EventOrganization has owner-configured fixed participant/visitor amounts; payment creates one participant commission per participant/event organization, independent of competition count. Manual commission creation was removed. A commission is reversed only when that participant has no active competition entries left in the event. |
| Separate voting systems/windows | Distinct partial unique indexes and server-side time-window checks are present. | Confirmed. |
| Payment success cannot be client-trusted | Payment recording is Owner-only; no public gateway callback exists yet. | Confirmed interim control. A signed provider webhook remains the next commerce task. |
| Entry pricing | Participants must never control `entryFee`; Owner is the price authority. | Fixed: `EventPricing` is Owner-managed. The first entry resolves `EVENT_REGISTRATION` (₹499 in the finalized example) and later entries resolve `COMPETITION_ENTRY` (₹199); category, competition, and event scopes are resolved server-side and snapshotted on each entry. |
| Organization registration workflow | Org Admin could create participant accounts but could not list event competitions or register them. | Fixed: approved organization admins can list event competitions and use the transactional organization registration endpoint, which verifies scope, organization membership, event approval, window, event ownership, category ownership, duplicate selection, and server-side pricing. |
| Public exposure | Public leaderboard/media routes could disclose draft or cancelled event data. | Fixed: both now require `PUBLISHED`, `LIVE`, or `COMPLETED` event status. |
| Support eligibility | A support vote could target any participant ID. | Fixed: support now requires the participant to be registered in the event and entered in that competition. |
| Session revocation | Logout previously relied only on client token disposal. | Fixed: logout increments a user token version; JWT validation rejects stale versions. |
| Public abuse and browser policy | Login and API calls had no throttling; CORS accepted all production origins. | Fixed: auth/global API rate limits and production origin allowlist configuration were added. |
