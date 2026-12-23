# KrikBuzz Live architecture

~~~mermaid
flowchart LR
  Browser[React browser] -->|JSON requests| API[Express API]
  API -->|queries and transactions| DB[(MongoDB replica set)]
  Browser <-->|Socket.IO or native WebSocket| Hub[Match streams]
  Demo[Demo worker] -->|delivery and outbox transaction| DB
  Feed[Sportmonks poller] -->|fixture, deliveries and outbox transaction| DB
  DB -->|pending match events| Publisher[Outbox publisher]
  Publisher -->|ordered delivery events| Hub
  Publisher -->|acknowledge or retry| DB
  DB -->|pending jobs| AI[Gemini worker]
  AI -->|commentary update| DB
  AI -->|commentary event| Hub
  API -->|grounded facts or moderation inputs| AI
~~~

## 1. Auth, API and persistence

`server/auth.js` handles signup, login, expiry and logout. Signup sends the name, email and password to Express. Express validates the fields, stores a salted scrypt hash and saves an expiring session. It returns a signed JWT and a public user object. The browser uses per-tab session storage and attaches the token to protected API calls. Express verifies the token, looks up the session, and reads the current role from MongoDB. Logout deletes the session. The browser follows the same HTTP contract for admin and fan views, with the server enforcing role access. MongoDB tracks a shared IP budget of 30 signup or login attempts per 15 minutes and a separate budget of eight login attempts per normalized email per two minutes. The IP limiter runs before JSON parsing. Both budgets expire automatically. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

`server/app.js` defines the routes and access checks. `server/index.js` connects MongoDB before opening the HTTP port. `src/api.js` calls endpoints from React and `src/session.jsx` shares the active session across pages.

| Collection | Stores | Main indexing |
|---|---|---|
| User, AuthSession | Profile, role, hash, session and expiry | Unique email, session ID and TTL |
| Match | Mode, source, score state, due time and latest seq | Match ID, fixture start |
| Delivery | Sequenced events, commentary, demo score snapshot | Unique match/seq and provider ID, over lookup, pending AI |
| MatchEvent | Pending ball publications, attempts, leases and acknowledgement | Unique match/seq, ordered pending lookup and acknowledged TTL |
| Prediction | Game, innings, over, fan, bucket, status and points | Unique fan per over, profile history, leaderboard |
| Chat, ChatQuota | Accepted messages and rolling write limits | Match history, quota TTL |
| Visit, Metric, Setting | Browser sessions, event inputs and chat policy | Match/session key, date and 90-day expiry for events |

## 2. Scoring, simulator and reconnect

`server/cricket.js` computes scores without a database or browser. At 12/0 from 1.4 overs, a wide adds one run and keeps the over counter at 1.4. A legal four changes it to 17/0 from 1.5. A legal wicket can complete the over at 2.0. The scoreboard shows the chase target during the innings break and carries first-innings extras into the scorecard history. The demo applies ICC limited-overs dismissal and free-hit rules. The provider adapter uses the published revised target and legal-ball limit for interrupted chases. It displays an extras total when stored deliveries reconcile with the official innings score, wickets and overs.

`server/matches.js` claims the next simulator tick by updating the due timestamp in MongoDB. The score, ball, sequence, outbox event and any over settlement commit together. Concurrent workers cannot claim the same tick. The process limits itself to one outstanding tick. Restarting resumes the stored state. Natural innings breaks do not reset the sequence. Five-over demo games make a full cycle easier to observe.

### Delivery outbox

The demo and provider writers commit each new delivery and its MatchEvent row in the same MongoDB transaction. The provider also queues its authoritative scoreboard snapshot with the last delivery of the batch. The publisher derives each ball frame from the persisted Delivery row, so match replay and live publication use the same sequence and data.

`server/outbox.js` starts when the backend starts. It leases the oldest pending sequence for each match, passes it to the WebSocket gateway, and acknowledges publication in MongoDB. A failed attempt backs off, and an abandoned lease expires after a crash. A retry at the head of one match does not block other matches. Acknowledged outbox rows expire after 24 hours. Pending rows do not expire, and Delivery rows remain available for historical replay.

A crash after the gateway accepts an event can cause a retry. The gateway and frontend apply each ball sequence once per subscriber, and a reconnect replays from the last sequence the browser processed. The outbox acknowledgement records the handoff to the gateway. A browser can reconnect even if it disconnected before receiving the frame. The outbox covers ball publication and its associated snapshots. Commentary, chat, and provider updates that contain no new delivery use their existing event paths.

`server/realtime.js` attaches subscribers to the live stream before reading the replay boundary. It buffers incoming events while it fetches missing deliveries in sequence order. After replay it sends contiguous buffered events and drops duplicates. `src/live.js` begins with a REST snapshot and then applies deliveries to it. On reconnect it sends the last processed sequence. Native browsers can use ordinary WebSocket frames and the React app uses Socket.IO for scores and secondary events. The deployment runs on a single backend instance for fan-out.

## 3. Predictions and fan chat

Fans choose a bucket while the named over is upcoming. The first recorded delivery, including a wide or no-ball, locks that over. A prediction write and the simulator both update the same match document to resolve races. After six legal balls the server scores pending predictions using the team’s total runs including extras. An incomplete over at innings end gets voided. The leaderboard sums stored points.

`server/chat.js` claims a write slot in MongoDB with a rolling maximum of five messages per ten seconds. It checks normalized text locally and uses Gemini when configured. Accepted messages are stored and broadcast to the match room. React renders message text as text, and admins can pause chat or remove individual messages.

## 4. AI and real cricket data

`server/ai.js` claims stored commentary jobs using timed leases. Each delivery immediately receives rules-based commentary, and Gemini later selects from phrasing generated using that delivery’s verified facts. The worker validates the response, persists the selected line and publishes the upgrade on the native and Socket.IO streams. A failed request leaves the fallback in place and schedules a retry with capped exponential backoff. Enabling Gemini also backfills earlier deliveries. A provider correction revokes the prior lease and starts a new job using the corrected facts. Score calculation and ball delivery run independently of Gemini.

Ask the Match reads the scorecard and delivery rows in a MongoDB snapshot. The previous-over query requires six legal deliveries and sums all recorded runs, including extras. Both delivery queries are scoped to the match, round, innings and snapshot sequence. The latest-delivery answer uses the stored cricket fields. Gemini can choose the presentation of a verified answer. After the model responds, the server reads a fresh snapshot and returns the answer with its source, timestamp and sequence. Invalid model output uses the database answer, and unsupported questions return `grounded: false` without a model request.

`server/provider.js` polls Sportmonks centrally and selects one response per fixture per poll. It deduplicates by provider delivery ID before calculating innings figures. Official innings totals drive the real scoreboard. An incomplete scorecard or failed live check retains the last confirmed score and timestamp. The match UI labels delayed scores, and a real chase target is displayed when the provider supplies it. Corrected events update their stored delivery, revoke pending commentary for the prior facts, and keep the same delivery sequence.

## 5. Analytics

`server/analytics.js` records a random browser ID and a session ID. Heartbeats update the same browser’s match session, and a return requires a separate recorded session. Historical engagement counts sessions started in the selected UTC dates and clips observed time at the end of the range. Time from the first to last visible heartbeat estimates engagement. Registered activity counts distinct signed-in accounts, while live presence counts established subscriptions on the connected gateway. Browser counts estimate browser profiles. Registration counts remain sitewide. Chat analytics separate policy rejections, provider-unavailable blocks and moderator removals. AI cost is an estimate for calls with recorded prices.

## 6. Scaling toward 100,000 concurrent viewers

Use a single sequencer per match and separate the simulator, feed ingestion, AI and gateways. The existing transactional outbox can feed a durable broker before events fan out across multiple gateway processes. Partition streams by match. Socket.IO gateways can use a Redis adapter for cross-instance fan-out. Native gateways need equivalent subscription, ordering and replay controls. Redis Pub/Sub alone does not retain missed events, so use an ordered event log or bounded database replay.

Serve frontend assets from a CDN, cache read-heavy fixture data, keep analytics aggregation off the fan-out path, and load-test before sizing workers and database indexes. Measure p95/p99 live delivery, replay throughput, and recovery from reconnect spikes. The current single-instance build has local timing assertions. Its concurrency capacity has not been measured.

## 20-minute technical walkthrough

| Time | Topic | Demonstration |
|---|---|---|
| 0–3 min | React, Express, MongoDB and JWT | Sign up, inspect the auth request and public user response. |
| 3–8 min | Legal deliveries, sequence numbers and replay | Open the live demo. Explain how a wide advances seq without advancing overs. Disconnect and resume a WebSocket client. |
| 8–12 min | Prediction windows, score settlement and ranking | Pick an over; check the profile and leaderboard after the over ends. |
| 12–15 min | Fan chat and match-grounded AI | Send a message, ask for run rate, then ask an unsupported question. |
| 15–18 min | Admin features and observed usage | Open the date filter, review unique browsers and connections, then pause and resume the simulator. |
| 18–20 min | Real-feed setup and deployment | Show data provenance, explain source lag, then trace production HTTPS and WSS endpoints. |
