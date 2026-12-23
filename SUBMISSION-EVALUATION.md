# KrikBuzz Live submission evaluation

**Local verdict: working demonstration. Submission verdict: not ready. Independent score: 73/100.**

## Scoring basis

AccioJob’s public rules require a repository, a live link and a 15–20 minute walkthrough. They describe problem understanding, build quality, AI judgment and explanation as judging criteria. The accessible public material and the supplied project brief contain neither the exact M1–M7 definitions nor numerical weights. An official M1–M7 mapping and an official weighted total are therefore unverified. The independent score below gives each of the ten requested areas ten points and credits observed behavior only. PASS applies within the stated test scope, PARTIAL indicates missing evidence or functionality, and FAIL indicates an unmet or undemonstrated deliverable. [AccioJob Round 2 rules](https://acciojob.com/aiopen/rules)

## Evidence and independent score

| Requested area | Status | Score | Implementation, evidence and limitation |
|---|---|---:|---|
| Authentication and authorization | PASS locally | 9/10 | [Authentication and session checks](server/auth.js#L99) and [admin middleware](server/app.js#L213). [Fourteen security tests](test/auth-security.test.js) cover scrypt, JWT claims and expiry, database roles, revocation, CORS, throttling and log redaction. A demoted admin’s existing token received 403. Hosted edge behavior remains unverified. |
| Cricket scoring and persistent model | PASS for the demo | 9/10 | [Delivery accounting](server/cricket.js#L86), [demo transaction](server/matches.js#L53) and [MongoDB schemas](server/models.js). [Scoring tests](test/cricket-scoring.test.js) verify legal balls, wides, no-balls, wickets, free hits, extras, innings and chase targets. The real-feed adapter has fixture-level evidence only. |
| Real-time delivery and reconnect | PASS locally | 9/10 | [Native and Socket.IO gateway](server/realtime.js) and [transactional publisher](server/outbox.js). [Integration tests](test/integration.test.js#L118) exercised ordered replay, reconnection, duplicate prevention and multiple clients. [Crash tests](test/outbox.test.js#L178) recovered committed deliveries after process termination. The recorded soak peaked at 209 ms delivery-to-client locally. Production WSS and cross-gateway delivery are unverified. |
| Prediction locking and scoring | PASS for the demo | 9/10 | [Prediction transactions and ranking](server/matches.js#L86) and [settlement](server/matches.js#L41). [API tests](test/predictions.test.js) cover simultaneous submissions, MongoDB uniqueness, wides/no-balls as the first delivery, six legal balls, 10/3/0 scoring, voided incomplete overs and leaderboard recovery. Chrome submitted a demo prediction. Real-fixture predictions are disabled. |
| Chat, moderation and rate limiting | PARTIAL | 9/10 | [Rolling MongoDB quota and moderation](server/chat.js) and [React message rendering](src/match.jsx#L245). [Security tests](test/chat-security.test.js) cover five attempts per ten seconds, two API processes, safe provider failure, HTTP 422 rejection and admin enforcement. Chrome exercised posting and markup-as-text. Gemini moderation was simulated, and the unconfigured app uses a local baseline filter. |
| AI commentary and grounded Ask | PARTIAL | 6/10 | [Commentary worker](server/ai.js#L75) and [Ask snapshot reads](server/ai.js#L245). [Commentary](test/commentary.test.js) and [Ask](test/ask.test.js) tests cover persistent retries, stale leases, provider corrections, malformed responses, revised facts and score immutability. Gemini selects approved phrasing from verified data. An authenticated Gemini call was not demonstrated. The optional innings summary earns zero credit. |
| Responsive UI and accessibility | PARTIAL | 7/10 | [Routes, keyboard skip link and telemetry](src/main.jsx), [match UI](src/match.jsx) and [admin dashboard](src/stats.jsx#L55). Desktop and 390 px Chrome completed the fan/admin flows without page overflow. Keyboard activation moved focus to main, and dashboard inputs had labels. A comprehensive accessibility audit and assistive-technology testing remain unverified. |
| Code quality, deployment and documentation | PARTIAL | 5/10 | [Production entry point](server/index.js), [build scripts](package.json), [Render config](render.yaml) and [Vercel rewrites](vercel.json). The build, local launch and regression suite ran successfully. Public hosting, Atlas, HTTPS/WSS, Git submission history and production endpoint smoke tests receive zero deployment credit. |
| Actual working demonstration | PARTIAL | 6/10 | [Local launcher](scripts/local-demo.js), fresh Chrome fan/admin checks and the [recorded 10-minute simulator run](../demo-simulator-audit-recheck.json). The earlier 600.132 s stored-delivery span recorded all 238 sequences at both storage and the client; maximum stored/client gaps were 2,657/2,736 ms, with zero duplicate stored sequences. Local automatic scoring works. The required public incognito demonstration was not verified. |
| 20-minute walkthrough readiness | PARTIAL | 4/10 | The [walkthrough sequence](ARCHITECTURE.md#20-minute-technical-walkthrough) points to working local actions verified in Chrome and the API suites. A timed walkthrough by the contestant, including the deployment and real-data segment, has not been observed. The walkthrough outline alone receives no credit. |
| **Independent total** | | **73/100** | Equal weighting selected for this evaluation. |

## Sportmonks and analytics production audit

Six focused tests passed after the fixes. [Production-audit tests](test/production-audit.test.js)

- **Provider connection — unverified live.** The local environment has no Sportmonks token or project .env. The backend request path exercised fixture doubles for livescores, catalog and configured matches, including the server-only auth parameter. A fresh frontend build excluded a synthetic Sportmonks token. Match and browser responses did not contain the fixture key. Subscription coverage, display authorization and an authenticated response remain unverified. [Sportmonks Cricket API guidance](https://www.sportmonks.com/blogs/how-to-build-a-live-cricket-score-tracker/)
- **Separation, duplicates and corrections — pass with fixtures.** [Projection and transactional import](server/provider.js#L64) keep provider matches under sm- IDs and the simulator under demo. Duplicate ID 7 stayed at sequence 1; a correction changed its stored runs, and the following delivery used sequence 2. Socket.IO delivered the correction and only the new ball. Replacements or deletions under a different provider event ID are outside the demonstrated correction behavior.
- **Freshness, downtime and availability — pass with fixtures.** [Poller and stale handling](server/provider.js#L200) distinguish the live poll from catalog or pinned responses. HTTP 503 and an incomplete innings preserved 4 runs and the prior confirmed timestamp. Recovery published 6 runs and a newer timestamp. Chrome showed no score for an incomplete fixture, labeled the cached 4/0 during downtime and showed 6/0 after recovery. Per-fixture timestamps are stored; the dashboard live-check timestamp is process-local.
- **Visitors, registrations and engagement — pass with fixtures.** [Visit ingestion and aggregates](server/analytics.js#L11) deduplicate repeated visible heartbeats by session and match. Concurrent duplicates produced one stored session; a separate session counted as a return. Date and match filters used real MongoDB records. Date-end clipping limited a cross-boundary fixture to 20 seconds. Browser totals estimate profiles; observed time estimates elapsed time between visible heartbeats, and registration totals remain sitewide.
- **Live presence and peaks — pass locally.** [Gateway presence](server/realtime.js) counted established subscriptions and distinct authenticated accounts. A rejected resume did not inflate counts. Match-level presence and stored peaks matched connected test clients. Current presence is directly observed in gateway memory; peak samples are stored in MongoDB. Cross-gateway totals were not tested.
- **Predictions, chat and AI — pass with fixtures.** [Dashboard aggregation](server/analytics.js#L52) reconciled an exact prediction, a stored chat acceptance, one policy rejection, one provider-unavailable block and one moderator removal. The tests compared Ask usage and failures with stored metric events. Token totals reflect reported usage; cost is estimated only for priced calls, and actual billed costs were not verified.

## Submission blockers and residual risks

- **FAIL on public delivery evidence.** The shared snapshot is not a Git checkout and no public submission URL was supplied. Public frontend/backend availability, Atlas, HTTPS/WSS and availability through 31 January are unverified.
- **PARTIAL on live dependencies.** Provider and Gemini paths passed fault-injection tests with controlled responses. Credentials, provider entitlements and real-service behavior have no result in this audit.
- **Remaining reliability limits.** Same-ID corrections persist, but provider updates without a new delivery use direct Socket.IO fanout instead of the ball outbox. Reconnect/REST reads expose stored corrections. An end-to-end load test and gateway failover test are absent.
- **Remaining security limits.** The browser stores bearer tokens in sessionStorage, which same-origin scripts can access. Hosted proxy attribution, production TLS/CORS, secret rotation and platform access logs were outside the audit. The local authorization suite demonstrated 401/403 enforcement.

## Five highest-priority improvements

1. Publish the submission repository and always-on frontend/backend. Verify public incognito access, Atlas, HTTPS/WSS, restart recovery and the mandatory APIs against those URLs.
2. Enable Sportmonks with authorized coverage and confirm a real match, correction, score timestamp and outage behavior against the provider’s response.
3. Configure Gemini and capture real success, timeout and fallback evidence for commentary, Ask and moderation.
4. Verify production connection and correction delivery under realistic concurrent traffic. Add a refresh or durable publication path for state-only provider corrections if uninterrupted cross-gateway updates are required.
5. Rehearse the timed walkthrough on the submitted URL. Cover native replay, a prediction lock, chat moderation, an AI fallback and the analytics date/match controls.

## Recorded runs

```text
npm test                 129 passed, 0 failed
Production audit          6 passed, 0 failed
npm run build            passed
Browser fan/admin smoke  passed at desktop and 390 px
Browser keyboard checks  skip link moved focus; analytics filters had labels
Browser provider fixture missing score, confirmed-score delay, and recovery passed
```

