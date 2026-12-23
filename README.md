# KrikBuzz Live

KrikBuzz Live is a cricket match centre for the India AI Open Full Stack Developer challenge. The continuous practice match runs at /match/demo. A configured Sportmonks integration adds real fixtures and scorecards. Fans can follow deliveries, call the next over, see their rank, chat, and ask questions about the match. Administrators can manage the simulator, moderate chat, and inspect recorded activity.

The stack is React, Vite, React Router, Tailwind CSS, Recharts, Express, Socket.IO, native WebSocket, MongoDB with Mongoose, and Gemini.

## Local walkthrough

Install Node.js 20.19 or later. Run these commands in the project folder.

~~~sh
npm ci
npm run demo:local
~~~

Open [KrikBuzz Live locally](http://127.0.0.1:5173). The walkthrough starts a temporary MongoDB replica set. Its first run may download the MongoDB binary. Its data resets on shutdown. 

| Account | How to access it |
|---|---|
| Fan | Sign up with a test address such as fan@krikbuzz.test and a password of at least ten characters. |
| Local walkthrough admin | admin@krikbuzz.test / local-walkthrough-admin. This account is seeded only in the loopback walkthrough. |
| Hosted admin | Bootstrap with your own ADMIN_EMAIL and ADMIN_PASSWORD in Render secrets. Remove the bootstrap password after creating the account. |

Open the demo and make a prediction. Wait for six legal balls in the selected over, then open the leaderboard or your profile. A wide or no-ball changes the score without advancing the legal-ball count. Open a second browser profile to see chat in real time.

## Persistent development database

1. Copy .env.example to .env and generate a unique JWT secret with `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`.
2. Set MONGO_URI to a MongoDB Atlas database, or run `docker compose up -d --wait`. The compose replica set listens only on loopback and uses a named volume.
3. Run `npm run server` and `npm run dev` in separate terminals. The Vite dev proxy targets port 4000. For another port, set KRIKBUZZ_DEV_API to the backend origin in the shell that starts Vite.
4. Run `npm test` and `npm run build`. Tests use an isolated replica set by default. KRIKBUZZ_TEST_MONGO_URI can point to a development replica set instead. The tests create and drop their own randomly named database.

### Environment variables

| Variable | Purpose |
|---|---|
| PORT, HOST | HTTP port and bind address |
| MONGO_URI | MongoDB connection with transaction support |
| JWT_SECRET | Server-only signing secret of at least 32 characters |
| CLIENT_ORIGINS | Comma-separated exact frontend origins. Use HTTPS in production. |
| TRUST_PROXY_HOPS | Trusted reverse proxy hops for IP rate limiting |
| DEMO_OVERS, DEMO_INTERVAL_MS | Default five overs per innings and 2,500 ms between deliveries |
| ADMIN_EMAIL, ADMIN_PASSWORD | Optional bootstrap admin |
| GEMINI_API_KEY, GEMINI_MODEL | Optional Gemini integration. Default gemini-3.1-flash-lite. |
| GEMINI_INPUT_USD_PER_MILLION, GEMINI_OUTPUT_USD_PER_MILLION | Optional approximate cost calculation |
| SPORTMONKS_API_TOKEN | Backend Cricket API v2 token |
| SPORTMONKS_DISPLAY_AUTHORIZED | Enable after receiving permission for the planned product use |
| SPORTMONKS_FIXTURE_IDS | Optional comma-separated provider IDs. Up to six pinned fixtures. |
| SPORTMONKS_POLL_MS | Source polling frequency. Default and minimum 15,000 ms. |
| VITE_API_ORIGIN | Public Render HTTPS origin for the Vercel build |

### API contract

Use Authorization: Bearer TOKEN on protected routes. Send JSON bodies with Content-Type: application/json. Errors include an error string.

| Method and path | Input and response | Access |
|---|---|---|
| GET /api/health | {"status":"ok"} | Public |
| POST /api/auth/signup | name, email, password → token and user | Public |
| POST /api/auth/login | email, password → token and user | Public |
| GET /api/auth/me | Current user | Signed in |
| POST /api/auth/logout | Revokes session | Signed in |
| GET /api/matches | Optional mode, page and limit → matches and realFeed | Public |
| GET /api/matches/:id | Match snapshot and aiEnabled | Public |
| GET /api/matches/:id/balls?since=0 | balls in ascending sequence, hasMore, lastSeq. Use limit up to 250 or tail up to 100. | Public |
| POST /api/matches/:id/predictions | round, innings, over, bucket 0–2 → prediction | Signed in |
| GET /api/matches/:id/leaderboard | Optional page and limit → leaderboard and hasMore | Public |
| GET /api/me/predictions | predictions, points and hasMore | Signed in |
| GET /api/matches/:id/chat | Optional before message ID and limit → messages and hasMore | Public |
| POST /api/matches/:id/chat | text → message. Prohibited messages return 422. | Signed in |
| POST /api/matches/:id/ask | question → answer and available provenance | Signed in |
| POST /api/matches/:id/simulate | Optional action start or stop → demo match status | Admin |
| GET /api/matches/:id/stats | Match and runs by over | Public |
| POST /api/analytics/visit | browserId, sessionId and matchId or empty string | Public |
| GET /api/admin/analytics | Optional from, to UTC dates and matchId | Admin |
| POST /api/admin/moderation | chatEnabled toggle | Admin |
| DELETE /api/admin/chat/:id | Removes a chat message | Admin |
| POST /api/admin/provider/refresh | Refreshes configured fixtures | Admin |

Native WebSocket clients open /ws?matchId=demo&since=150. The next delivery frame has type "ball" and seq 151. The server sends the remaining history, a ready frame, and then new deliveries. Reconnect with the last sequence actually processed. Socket.IO clients use /socket.io/ and emit join-match with {matchId, since}. They receive the ball stream plus match, chat, leaderboard and correction events. Both streams carry commentary updates with type "commentary", the delivery seq and its commentaryRevision. Apply an update to the matching delivery revision, which defaults to zero. Replay and the ball history endpoint include the stored commentary.

### External services

Sportmonks lists ball-by-ball access and a limit of 2,000 requests per hour per endpoint. Its Major plan is listed at €29/month and its World plan at €75/month. Check the exact India–Sri Lanka fixture coverage before choosing a plan. Roanuz also lists ball-by-ball access, and certain plans offer push delivery. [Sportmonks plans](https://www.sportmonks.com/cricket-api/plans-pricing/) · [Roanuz plans](https://sports.roanuz.com/sports-plans/)

Sportmonks product guidance describes app display and caching. Its terms restrict reproduction, storage and redistribution without prior written consent. Obtain written confirmation for this project’s domain, cached delivery data, normalized browser API and WebSocket stream. Confirm Gemini processing rights separately if forwarding provider-specific data. The real feed is gated on SPORTMONKS_DISPLAY_AUTHORIZED. It uses provider scores and reports its last sync. Real-mode predictions remain disabled because a delayed polling feed cannot reliably enforce a first-delivery cutoff. [Sportmonks terms](https://www.sportmonks.com/terms-of-service/) · [Product guidance](https://www.sportmonks.com/integrity-support/) · [Cricket API documentation](https://docs.sportmonks.com/v2/cricket-api)

Without a Gemini key the demo uses rules-based commentary, calculated answers and a baseline chat filter. With Gemini configured, moderation API failures block delivery of the message. At the default cadence, enabling per-ball commentary could request roughly 34,560 calls per day for the demo alone. Set API quotas and cost limits for continuous hosting. [Gemini structured output](https://ai.google.dev/gemini-api/docs/structured-output)

### Deployment plan

1. Put this project in a Git repository that the hosting accounts can access. Create an Atlas database, a restricted application user and an IP access list for Render outbound addresses. [Atlas setup](https://www.mongodb.com/docs/atlas/getting-started/)
2. Connect the repository to Vercel and Render. Deploy the backend using render.yaml or configure build `npm ci --omit=dev`, start `npm start`, and health probe /api/health. Use one always-on instance. Render Free sleeps after 15 minutes without inbound traffic. [Render Free](https://render.com/docs/free) · [Render WebSockets](https://render.com/docs/websocket)
3. Set MONGO_URI, JWT_SECRET, CLIENT_ORIGINS and integration credentials in Render. Set VITE_API_ORIGIN in Vercel to the HTTPS Render origin and rebuild. The app rewrite serves deep links. [Vercel Vite setup](https://vercel.com/docs/frameworks/frontend/vite)
4. Open the public app in incognito. Test health, signup, login, matches, ball history, prediction, leaderboard, chat, Ask, and the admin-only simulate route against the public backend. Verify native WSS and Socket.IO separately. Disconnect and resume from the last processed sequence, test one full predicted over, and inspect production logs for errors.
5. Keep the service, Atlas database, Vercel project and any required provider access active through 31 January 2027.

### Implemented and pending

Local desktop and mobile Chrome checks cover live updates and the main fan and admin flows. Automated verification also covers auth and revocation, role checks, scoring, duplicate awards, native and Socket.IO replay, transactional outbox rollback, process-crash recovery, idempotent publication retries, database writes, rate-limited chat, fallback Q&A, provider mapping against documented fields, and observed analytics. Real Sportmonks and Gemini requests, public hosting, Atlas connectivity and production endpoint tests await account access and credentials. Optional AI innings summaries and real-mode over predictions are pending. The initial workspace had no existing project in the inspected folders. See [the architecture and walkthrough](ARCHITECTURE.md).

### AI usage log

- Codex generated, reviewed and tested the implementation and prepared the delivery and walkthrough documentation.
- The built-in ImageGen tool generated [the stadium photo](public/stadium.png). Prompt: “High angle editorial photograph of a real-looking Indian cricket ground at night, a bright oval of emerald grass against dark charcoal crowd, the pitch with a few very small players in the far right half, vibrant stadium floodlights at upper right, moody shadows, slight atmosphere, restrained film grain, deep ink black and olive green grading. Cinematic landscape composition, useful unobstructed very dark negative space across left third for HTML headline and a dense right-weighted stadium composition, realistic cricket oval with a single central wicket strip and boundary rope, credible stands. No typography, brand marks, real teams, logos or watermark.”
- At runtime, successful external Gemini calls record purpose, status and available token counts. Setting both price variables enables approximate cost. The AI activity log excludes chat and question text.
