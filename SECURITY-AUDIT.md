# KrikBuzz Live authentication and authorization audit

## Scope and result

Tested the actual Express HTTP API against an isolated MongoDB replica set. Separate API listeners shared that database for the session and throttling tests. The baseline passed 6 of 11 checks. It failed on an unusable stored password hash, a signed token with no expiration claim, inconsistent signup and login throttling, the absence of an account-level login budget, and request identifiers in error logs. The database session expiry still applied to the expiry-claim baseline case. The completed audit passed all 14 security tests. The full regression suite passed 123 of 123 tests.

## Verification

| Control | Observed result |
| --- | --- |
| Signup and login | Signup returned 201 and assigned the fan role. Login returned 200, a signed token, and public user fields. The password hash was excluded from API responses and default database projections. |
| Password storage | Independent verification with the fixture password matched scrypt with N=32,768, r=8 and p=3. Two users with the same password had distinct 16-byte salts. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt) |
| Login failures | An incorrect password, an unknown account, and an unusable stored hash all returned the same 401 response and created zero sessions. |
| Token and session lifetime | Issued JWTs had a 12-hour lifetime. An expired JWT, a token missing its expiration claim, an incorrect audience, and an expired database session each returned 401. |
| Logout and revocation | Logout returned 204 and deleted the selected session. Another API listener rejected that token with 401. A separate active session stayed valid, and deleting it also produced 401. |
| Protected endpoints and role changes | Unauthenticated requests returned 401 on all 11 tested protected routes. Fans received 403 on all five tested admin actions. Sending a role at signup still created a fan, and the attempted profile role edit returned 404. An existing admin token lost admin access immediately after the database role changed to fan. |
| Input validation | Invalid JSON, invalid fields, an invalid message ID, and a string supplied for an admin boolean returned 400. An oversized request returned 413. |
| CORS | The exact configured HTTPS origin received an allow header and could preflight an Authorization request. Other origins received no allow header. The configured origin still needed a valid token for protected requests. Production configuration rejected HTTP, wildcard, and path-bearing origins. |
| Signup and login throttling | MongoDB enforced 30 signup or login requests per IP per 15 minutes before JSON parsing. Both API listeners and a replacement listener enforced the exhausted budget. A separate shared budget allowed eight login attempts per normalized email per two minutes. Concurrent requests for the last account slot returned 401 and 429, and expiration restored access. [OWASP login throttling](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling) |
| General API throttling | The 361st request in the test minute returned 429 with a no-store cache policy. This general limiter is per process. |
| Application logs | A simulated database failure returned a generic 500. Logs contained the route template and error class. The route parameter, raw error details, token, password, and signing secret were absent. An invalid database configuration also kept the synthetic credential out of startup diagnostics. [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude) |
| Secret configuration | Missing, short, and blank signing keys prevented startup. An established administrator could still sign in after removal of the bootstrap password from the environment. A production frontend build contained none of the five synthetic server-only values supplied to the build for JWT signing, MongoDB, admin bootstrap, Gemini, and Sportmonks. |

The login quotas count attempts, including successful attempts, in fixed windows. Denied attempts leave the expiry unchanged. MongoDB sets the window using its own clock, and bucket identifiers are keyed digests.

## Test evidence

```text
scrypt matched N=32768, r=8, p=3 with independent 16-byte salts; JWT lifetime is 12 hours.
Two instances shared the 30-attempt IP budget. A replacement instance rejected the next attempt.
The final account slot produced HTTP 401 and 429. Expiring the window restored access.
```

[Automated security tests](test/auth-security.test.js), [authentication and session checks](server/auth.js), [HTTP middleware and error handling](server/app.js), and [startup diagnostics](server/index.js).

The checks cover the application, its local API instances, and the built frontend assets. Hosted proxy behavior and platform access logs were outside the test environment. The deployment config uses one trusted proxy hop, so deployed IP attribution depends on the edge forwarding topology. [Express proxy configuration](https://expressjs.com/en/guide/behind-proxies.html)

