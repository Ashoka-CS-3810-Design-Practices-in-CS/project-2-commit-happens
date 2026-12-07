# Ashoka CatalogIQ: how everything works

**Ashoka CatalogIQ** is Ashoka's Library Management and Book Discovery System: Project 4 of
the brief, built by Commit Happens to the scope of Assignment 4 (A4) and the technical
design of Assignment 5 (A5). Its catalogue is the library's own Computer Science holdings
register (`data/comp-sc-books.xlsx`). This file explains how to run it, how each part
works, what changed for A5, where AWS has to be added, and what has and has not been
verified.

Contents

1. [Run it locally](#1-run-it-locally)
2. [What is in the folder](#2-what-is-in-the-folder)
3. [Architecture](#3-architecture)
4. [Where AWS needs to be added](#4-where-aws-needs-to-be-added)
5. [How each feature works](#5-how-each-feature-works)
6. [Data model](#6-data-model)
7. [API reference](#7-api-reference)
8. [Tests and what they prove](#8-tests-and-what-they-prove)
9. [Differences from A4, and what is not done](#9-differences-from-a4-and-what-is-not-done)
10. [Assignment 5 changes, and where they are](#10-assignment-5-changes-and-where-they-are)
11. [Running it on a single Ubuntu VM](#11-running-it-on-a-single-ubuntu-vm)

---

## 1. Run it locally

Needs Node 20.12 or newer and Docker. No AWS account is needed to run locally.

```bash
npm install
npm run db:up        # local PostgreSQL 16 in Docker, on 127.0.0.1:5455
npm run migrate      # creates the schema
npm run seed         # the holdings register + sample users, loans, holds, lists, reviews, discussions
npm start            # http://localhost:3000
npm test             # 78 tests, uses a separate database (ashoka_library_test)
npm run enrich:google  # optional: covers and missing details from Google Books (needs GOOGLE_BOOKS_API_KEY)
```

Sample accounts (all with the password `20ef347c94d6`):

| Email | Role | Useful for seeing |
|---|---|---|
| `aarav@ashoka.edu.in` | student | a loan, a wishlist, interests, editor on a shared course list |
| `kabir@ashoka.edu.in` | student | an overdue loan, first in the hold queue for *Operating system concepts* |
| `sara@ashoka.edu.in` | student | a hold that is READY for pickup (*Database systems*), and its notification |
| `prof.rao@ashoka.edu.in` | professor | owner of two course lists (required/suggested books); moderates the CS-2340 discussion, where one question waits for approval (30-day loans) |
| `librarian@ashoka.edu.in` | librarian | the Library desk: checkout, return, overdue, catalogue |
| `admin@ashoka.edu.in` | admin | the Accounts page: roles, deactivation |

`npm run seed -- --reset` wipes everything and seeds again. `npm run import:holdings`
loads (or re-loads) the holdings register into an existing database without touching
anything else; copies already present are skipped, so it is safe to run again after the
register is updated (`npm run import:holdings -- path/to/new.xlsx`). `npm run db:down` stops the
database container. To change settings, copy `.env.example` to `.env`.

Without AWS, three things run in a local stand-in mode, chosen by environment variables:

| Concern | Local (default) | On AWS |
|---|---|---|
| Cover images | `STORAGE_DRIVER=local`: files in `var/storage/` | `STORAGE_DRIVER=s3` |
| Email | `MAIL_DRIVER=console`: printed to the log, not sent | `MAIL_DRIVER=ses` |
| Scheduled jobs | `JOBS_DRIVER=inprocess`: timers in the web server | `JOBS_DRIVER=external` |

---

## 2. What is in the folder

```
ashoka-catalogiq/
  data/comp-sc-books.xlsx     the library's Computer Science holdings register (850 copies)
  migrations/001_schema.sql   the A4 database schema, with constraints and indexes
  migrations/002_a5_changes.sql  A5 changes: sessions, cover_image, reviews, required flag,
                              discussion rooms, call numbers, email retry schedule
  src/
    server.js                 entry point (npm start)
    app.js                    Express setup: security headers, sessions, API, static client
    routes.js                 API layer: every endpoint, with its role check
    auth.js                   password hashing, session cookie, role middleware
    config.js                 every environment variable, read in one place
    db.js                     connection pool and the transaction helper
    http.js                   error types, error-to-response mapping, logging
    migrate.js  seed.js       schema migrations, sample data
    import/
      xlsx.js                 dependency-free .xlsx reader (zip + XML)
      holdings.js             holdings register -> book / edition / copy (npm run import:holdings)
    services/                 the library rules (domain layer)
      holds.js                hold queue: place, cancel, promote, expire
      circulation.js          checkout, return, overdue
      catalogue.js            search, add/edit/remove, duplicates, covers, import
      lists.js                reading lists, sharing, permissions, discussion rooms
      reviews.js              book reviews and ratings (FR14)
      recommendations.js      the recommendation algorithm
      profile.js              reading profile, wishlist, interests, analytics
      notifications.js        in-app notifications and the email worker
      users.js                register, login, administrator account management
    aws/                      THE ONLY CODE THAT TALKS TO AWS
      storage.js              S3 + CloudFront (and the local stand-in)
      mailer.js               SES (and the console stand-in)
      secrets.js              Secrets Manager
    jobs/
      index.js                hold expiry + email retry, and the local timers
      run.js                  one-shot runner for a scheduled task
  public/                     the web client (index.html, app.js, styles.css; no build step)
  test/                       78 automated tests
  deploy/                     IAM policy, bucket policy, CORS and lifecycle rules to paste into AWS
  Dockerfile                  the image that runs on AWS
  docker-compose.yml          local PostgreSQL only
  .env.example                every setting, annotated
```

---

## 3. Architecture

A three-tier modular monolith, as proposed in A4 section 6.

```
Browser (public/app.js)        displays data, collects input; decides nothing
      |  HTTPS, JSON
API layer (src/routes.js)      who is asking? is their role allowed? is the input well-formed?
      |  function calls
Domain layer (src/services/)   the library rules; each operation is one database transaction
      |                 |                    |
PostgreSQL          object storage        email
(src/db.js)         (src/aws/storage.js)  (src/aws/mailer.js)
```

Rules that hold everywhere:

- **The client is not trusted.** Hiding a button is a convenience. Every permission and
  every availability decision is made again on the server.
- **One operation, one transaction.** `withTx()` in `src/db.js` wraps each operation. If
  anything throws, everything rolls back, so a loan, a copy status and a queue change are
  never saved partially (A4 ER9).
- **One lock order.** Any operation that touches copies or holds first locks the edition
  row, then copy rows, then hold rows. Two conflicting requests therefore queue up rather
  than deadlock, and the second sees the first one's result before it decides.
- **The database is the last line of defence.** Unique and exclusion constraints make the
  bad states impossible even if application code has a bug (section 6).
- **AWS is behind three small files.** Nothing outside `src/aws/` imports the AWS SDK.

---

## 4. Where AWS needs to be added

Every place is marked in the code with a comment that starts `AWS-INTEGRATION [n: service]`
and says what to create and why. List them all with:

```bash
grep -rn "AWS-INTEGRATION" --exclude-dir=node_modules --exclude=HOW_IT_WORKS.md .
```

**The AWS code is written but has never been run against a real AWS account.** The S3,
SES and Secrets Manager code paths in `src/aws/` use the official SDK and follow its
documented calls, but only the local drivers were exercised (by the tests and by hand).
Expect to debug the first real deployment, most likely around IAM permissions, bucket
CORS and the CloudFront origin policy.

### The eight integration points

| # | AWS service | Replaces locally | Marked in | Switch |
|---|---|---|---|---|
| 1 | **RDS for PostgreSQL** | Docker Postgres | `src/config.js`, `src/db.js`, `src/migrate.js`, `migrations/001_schema.sql`, `docker-compose.yml` | `DATABASE_URL`, `DB_SSL=true` |
| 2 | **Secrets Manager** | values in `.env` | `src/aws/secrets.js`, `src/config.js` | `APP_SECRET_ARN` |
| 3 | **S3** | `var/storage/` folder | `src/aws/storage.js`, `src/services/catalogue.js`, `src/app.js` | `STORAGE_DRIVER=s3`, `S3_BUCKET` |
| 4 | **CloudFront** | `/media/...` route | `src/aws/storage.js` (`publicUrl`), `src/app.js` | `CLOUDFRONT_DOMAIN` |
| 5 | **SES** | log line | `src/aws/mailer.js`, `src/services/notifications.js` | `MAIL_DRIVER=ses`, `SES_FROM_ADDRESS` |
| 6 | **EventBridge Scheduler** | timers in the server | `src/jobs/index.js`, `src/jobs/run.js`, `src/routes.js` | `JOBS_DRIVER=external`, `JOBS_TOKEN` |
| 7 | **Compute + load balancer** (ECR, ECS Fargate or Elastic Beanstalk, ALB, ACM; optionally WAF) | `npm start` | `Dockerfile`, `src/server.js`, `src/app.js`, `src/auth.js`, `src/services/users.js` | `NODE_ENV=production`, `PORT` |
| 8 | **CloudWatch Logs** | terminal output | `src/http.js` (`log`) | none: stdout is collected automatically |

### What to create, in order

Region used in the examples: `ap-south-1` (Mumbai).

**Step 1. Network.** One VPC with public subnets (for the load balancer) and private
subnets (for the app and the database). Security groups: load balancer accepts 443 from
anywhere; app accepts its port only from the load balancer; database accepts 5432 only
from the app.

**Step 2. RDS [1].** PostgreSQL 16, in the private subnets, not publicly accessible,
automated backups on, parameter `rds.force_ssl=1`. Create the database `ashoka_library`.
The connection string becomes `DATABASE_URL`. `db.js` currently uses
`rejectUnauthorized: false` when `DB_SSL=true`, which encrypts the connection but does
not verify the server certificate; the comment there shows the two-line change to verify
it with the RDS CA bundle.

**Step 3. Secrets Manager [2].** One secret holding JSON:

```json
{ "DATABASE_URL": "postgres://USER:PASSWORD@ENDPOINT:5432/ashoka_library",
  "SESSION_SECRET": "64 random characters",
  "JOBS_TOKEN": "64 random characters" }
```

Put its ARN in `APP_SECRET_ARN`. The app reads it once at start-up. In production the app
refuses to start if `SESSION_SECRET` is still the development default.

**Step 4. S3 [3].** One bucket with *Block all public access* on. Then:

```bash
aws s3api put-bucket-lifecycle-configuration --bucket BUCKET --lifecycle-configuration file://deploy/s3-lifecycle.json
aws s3api put-bucket-cors --bucket BUCKET --cors-configuration file://deploy/s3-cors.json
```

The lifecycle rule deletes anything under `pending/` after a day (uploads that were never
confirmed). The CORS rule is needed because the browser uploads directly to S3; edit the
site domain in the file first.

**Step 5. CloudFront [4].** A distribution whose origin is the bucket, using Origin Access
Control. Apply `deploy/s3-bucket-policy.json` to the bucket (fill in the ids): it lets
that one distribution read `covers/*` and nothing else. The distribution's domain becomes
`CLOUDFRONT_DOMAIN`.

**Step 6. SES [5].** Verify a sender domain or address and set `SES_FROM_ADDRESS`. A new
SES account is in the sandbox and can only send to verified addresses, so request
production access before a real demo to other people.

**Step 7. IAM.** Create a role for the application and attach `deploy/iam-policy.json`
(fill in the placeholders). It grants exactly: read/write/delete objects in the bucket,
read the one secret, send email from the one identity. The SDK picks the role up
automatically. Do not create access keys and do not put any in environment variables.

**Step 8. Compute [7].** Build the image and push it to ECR (commands are at the top of
`Dockerfile`). Run it as an ECS Fargate service (or Elastic Beanstalk's Docker platform)
in the private subnets with the role from step 7 and these environment variables:

```
NODE_ENV=production      PORT=3000
STORAGE_DRIVER=s3        S3_BUCKET=...        CLOUDFRONT_DOMAIN=...     AWS_REGION=ap-south-1
MAIL_DRIVER=ses          SES_FROM_ADDRESS=...
JOBS_DRIVER=external     DB_SSL=true          APP_SECRET_ARN=...
```

Put an Application Load Balancer in front: HTTPS listener on 443 with an ACM certificate,
port 80 redirecting to 443, target group health check path `/healthz`. In production the
session cookie is marked `Secure` and an HSTS header is sent, so the site only works over
HTTPS. Optional: an AWS WAF rate-based rule on `/api/auth/login`, because the built-in
login limiter counts per server instance.

**Step 9. Schema and first accounts.** Run once, as a one-off task with the same image,
role and environment: command `node src/migrate.js`. For a demo with sample data, also
`node src/seed.js` with `SEED_PASSWORD` set to something other than the default. For a
real launch do not seed; create the first admin by registering and then promoting that
row to `admin` directly in the database (there is no self-service way to become admin, on
purpose).

**Step 10. EventBridge Scheduler [6].** One schedule, `rate(15 minutes)`, using either
target:

- (a) an API destination that sends `POST https://YOUR-DOMAIN/internal/jobs/run` with the
  header `x-jobs-token: <JOBS_TOKEN>`, or
- (b) ECS RunTask on the same task definition with the command `node src/jobs/run.js`.

This is what expires uncollected holds and sends and retries email. With
`JOBS_DRIVER=external` the server's own timers are off, so **if this schedule is missing,
holds only expire when someone happens to touch that edition, and no email is sent.**

**Step 11. Logs [8].** Nothing to write. The app prints one JSON object per line to
stdout; ECS (awslogs driver) and Elastic Beanstalk ship that to CloudWatch Logs.

---

## 5. How each feature works

FR and ER numbers refer to A4 sections 4.2 and 5.3.

### 5.1 Accounts and roles (FR1)

- **Register** (`users.js`): the email must end in `@ashoka.edu.in` (`ALLOWED_EMAIL_DOMAIN`).
  The account is always a student, whatever the request body says; other roles are
  assigned by an admin. Errors are per field.
- **Passwords** (`auth.js`): salted scrypt, stored as `scrypt$salt$hash`.
- **Login**: a wrong password and an unknown email get the same message, so the form does
  not reveal who is registered. Ten failures per email in 15 minutes locks that email out
  temporarily.
- **Session** (A5 S8): an opaque random token (32 bytes) in an HttpOnly, SameSite=Lax
  cookie. The database keeps only its SHA-256 in `app_session`, with a 12-hour expiry.
  Signing out deletes the row, so a copied cookie stops working at once. The session and
  user rows are read on every request, which is why a role change or a deactivation takes
  effect on the very next request.
- **Role check**: `requireRole(...)` on each route in `routes.js`. The matrix:

| Area | student, professor, researcher, staff | librarian | admin |
|---|---|---|---|
| Search, book pages, holds, wishlist, profile, lists, reviews, list discussions, recommendations, analytics | yes | yes | yes |
| Remove another reader's review | no | yes | no |
| Remove any message in a list discussion | list owner only | list owner only | yes |
| Catalogue management, covers, checkout, return, overdue | no | yes | no |
| Accounts and roles | no | no | yes |

  Professors additionally may attach a course code to a list, and get 30-day loans.
- **CSRF**: every non-GET `/api` request must carry an `X-Requested-With` header, which a
  cross-site form or image cannot send.

### 5.2 Book, edition, copy

Three separate things (A4 Q2), and the whole design leans on the split:

- a **book** is the work (title, authors, subjects). Lists, wishlists and recommendations
  point at books.
- an **edition** is a catalogue entry (ISBN, publisher, year, shelf call number, cover). Search returns
  editions and **holds attach to editions**, because a waiting reader accepts any copy.
- a **copy** is one physical item with a barcode. **Loans attach to copies.**

The brief's requirement to keep availability, holds and borrowing history distinct maps
onto three different things in the database:

| Concept | Where it lives | Stored or computed |
|---|---|---|
| Availability | count of the edition's copies with status `AVAILABLE` | computed on every read; there is no counter column to go stale |
| Borrowing record | `loan` rows; open while `returned_at` is null, history afterwards; never deleted | stored |
| Hold queue | `hold` rows with a status and a `queue_position` | stored |

A `RESERVED` copy does not count as available, so availability reads 0 while someone is
waiting.

### 5.3 Search (FR2) — `searchCatalogue` in `catalogue.js`

1. The query is cut into words (letters and digits only, so user input can never break the
   query syntax). Each word becomes a prefix match and all words must match.
2. Words are matched against `edition.search_doc`, a full-text column built from the
   title (weight A) and author names (weight B) with a GIN index. English stemming is on,
   so "algorithms" finds "Algorithm". A 13-digit query also matches the ISBN exactly.
3. Filters (author, subject, year from/to, available now) are ANDed on. A subject also
   matches books filed under its child subjects. A reversed year range is rejected.
4. Order: relevance, then year (newest first), then edition id.
5. **Keyset pagination**: the response includes `next_cursor`, which encodes the last
   row's (relevance, year, id). The next page asks for rows strictly after it. Because the
   id makes the order total, an edition can be neither skipped nor repeated even if rows
   are added between pages.

`search_doc` is rebuilt inside the same transaction as any edit to a title or author, so
search never lags behind the catalogue. Records marked `NEEDS_REVIEW` and removed records
are excluded.

### 5.4 Holds (FR6 to FR8) — `holds.js`

This is the central algorithm (A4 Algorithm 1). Two invariants are kept at all times:

- **I1**: the WAITING holds of an edition have positions exactly 1..n.
- **I2**: an edition has WAITING holds only when none of its copies is AVAILABLE.

Hold states: `WAITING -> READY -> FULFILLED`, with `CANCELLED` and `EXPIRED` as exits.
Copy states: `AVAILABLE -> ON_LOAN -> RESERVED or AVAILABLE`.

- **Place** (`placeHold`): under the edition lock, rejected if a copy is available right
  now (borrow it instead), if the user already holds or has borrowed this edition, or if
  they already have five active holds. Otherwise inserted at position n+1. Two people
  clicking together get n+1 and n+2 because the second waits for the lock.
- **Cancel** (`cancelHold`): a WAITING hold is cancelled and everyone behind moves up one.
  A READY hold is cancelled and its reserved copy passes on. Someone else's hold is
  reported as "not found".
- **Promote** (`promoteNext`): called whenever a copy becomes free (return, cancellation,
  expiry, or a librarian adding a copy). If someone is waiting, the first hold becomes
  READY with a 48-hour deadline, the copy becomes RESERVED, everyone else moves up, and a
  notification row is written, all in that one transaction. If nobody is waiting, the
  copy becomes AVAILABLE.
- **Expire** (`expireDueHolds`): READY holds past their deadline become EXPIRED, the user
  is told, and the copy is promoted to the next reader. This runs from the scheduled job
  and also "on access": placing a hold, cancelling, checking out, and opening a profile
  all expire stale holds first, so nobody is ever shown a pickup window that has passed.

### 5.5 Checkout, return, overdue (FR4, FR5) — `circulation.js`

All librarian-only, by barcode, for in-person borrowing.

- **Checkout**: locks the edition and the copy. An AVAILABLE copy can go to any active
  borrower. A RESERVED copy can only go to the reader it is reserved for, and that marks
  their hold FULFILLED. The due date is the end of the day (Asia/Kolkata), `loan_days`
  after checkout, where `loan_days` comes from the `loan_policy` table by role (14 days;
  30 for professors). Changing that table affects new loans only.
- **Two librarians, one last copy**: both requests lock the same edition row; the second
  waits, then sees the copy is ON_LOAN and is refused. If the application logic were
  wrong, the unique index "one open loan per copy" would still refuse the second insert.
- **Return**: closes the loan and calls `promoteNext`. The desk screen tells the librarian
  either "available again" or "keep at the desk, reserved for X until ...".
- **Renewal is not in version 1** (A5 S2): no FR covers it and it interacts with the queue
  rules. The endpoint and the `renewed_count` column were removed.
- **Overdue** is never stored. It is `returned_at IS NULL AND due_at < now()`, computed in
  the query, so it cannot be out of date.

### 5.6 Catalogue management (FR3) — `catalogue.js`

- **Add**: title, at least one author, a year (or a shelf call number), and an ISBN, a
  publisher or a call number are required. The holdings register has no publication
  years, so a shelved holding with a call number counts as complete.
  ISBN-10 and ISBN-13 are accepted, the check digit is verified, and everything is stored
  as ISBN-13.
- **Duplicates, in tiers**: an exact ISBN match is blocked and points to the existing
  record. A probable match (title trigram similarity of 0.8 or more, same first author,
  and a year within two or the same publisher) returns the candidates and the librarian
  chooses: add a copy, add an edition, or tick "create as a new book anyway". Nothing is
  ever merged automatically, because a wrong merge would corrupt loan and hold history.
- **Incomplete records** (possible from import) are saved as `NEEDS_REVIEW`, hidden from
  search, and listed on the Library desk until completed.
- **Remove** is a soft delete (`removed_at`), so history keeps its references. It is
  refused while any copy of the edition is on loan or reserved (ER4).
- **Audit**: every create, edit, removal and cover change writes a row to `audit_log`.
- **Import**: an ISBN can be fetched from Open Library. The record and its cover are
  copied into our own database and storage, so search never depends on Open Library being
  up. If the cover cannot be fetched the record is still saved with a placeholder.

### 5.7 Cover images (A4 Q12) — `catalogue.js` + `src/aws/storage.js`

The database stores what the image is and where it is in a `cover_image` row (A5 S7:
object key, type, size, SHA-256, source, licence, uploader), referenced by
`edition.cover_image_id`.
Object storage holds the bytes. Upload is three steps, and the image never passes through
the application server:

1. The librarian picks a file. The server checks the declared type (JPEG or PNG) and size
   (2 MB or less) and returns a short-lived signed upload URL under `pending/<edition>/`.
2. The browser sends the file straight to storage with that URL (S3 on AWS).
3. The browser asks the server to confirm. The server reads the real size and the first
   bytes of the stored object, checks it truly is a JPEG or PNG, copies it to
   `covers/<edition>/<uuid>.<ext>`, hashes it, and only then writes the `cover_image` row,
   the edition pointer and the audit row in one transaction.

Object first, database reference last: if anything fails in between, the worst outcome is
an unused object (removed by the lifecycle rule), never a catalogue row pointing at
nothing. A rejected or failed upload leaves the placeholder or the previous cover (ER6).
Readers load covers from CloudFront; the bucket itself is private.

### 5.8 Reading lists and sharing (FR9, FR10) — `lists.js`

A list has one owner, a visibility, and any number of contributors who are editors or
viewers.

| Action | Owner | Editor | Viewer | Anyone else |
|---|---|---|---|---|
| View | yes | yes | yes | only if public |
| Add, remove, reorder books; edit title | yes | yes | no | no |
| Change visibility, manage contributors, delete | yes | no | no | no |

- **Visibility**: private (owner only, even if people were invited earlier), shared (owner
  and contributors), public (every signed-in user, and listed under Public lists).
- **One rule, used everywhere**: `visibleTo()` produces the SQL condition from A4 Q8 and
  every query that returns a list goes through it, so no screen can forget it.
- **Hidden means nonexistent**: a list you may not see returns the same "not found" as a
  list that does not exist, including by direct URL and when bookmarking.
- **Invites** go by email, several at once. If any address is unknown the whole request is
  rejected, so the owner never wrongly believes someone was added. Invited people get a
  notification.
- **Course codes** can only be set by professors.
- **Required or suggested** (A5 S9): owners and editors can mark each entry required; course
  lists show "Required" / "Suggested" badges and a required count.
- **Sorting** (A5 6.4): by recency, bookmarks, title or course code.
- **Discussion room**: see 5.15.
- **Live availability**: each entry shows "x of y editions available" and how many readers
  are waiting, read from the same copy and hold rows as everything else.
- **History**: every change is appended to `list_activity`.
- Entries cannot be duplicated (primary key on list and book); an empty title is rejected.
- An admin can reassign a list whose owner was deactivated (API only, no screen).

### 5.9 Reading profile (FR11) — `profile.js`

A page, not a table. It reads the user's own loans (current, with overdue flags, and
history), active holds (queue position or pickup deadline), wishlist, interests and lists
from the same rows the rest of the system uses, so it cannot disagree with them. It is
only ever built for the signed-in user; there is no endpoint that takes another user's id.

### 5.10 Recommendations (FR12) — `recommendations.js`

A4 Algorithm 3, deterministic, no machine learning model, no randomness.

1. **Seeds** = books the user has borrowed or wishlisted. **Interests** = subjects they
   ticked on their profile.
2. If there are fewer than 3 seeds and no interests: return the most-borrowed books.
3. **List co-occurrence**: for every *public* list *owned by someone else* that contains
   seed books, each other book on it scores `2 x (number of the user's books on that list)`.
4. **Subject overlap**: each subject gets weight = number of seed books with it, plus 1 if
   it is a declared interest. For the 10 heaviest subjects, each of that subject's 50
   most-borrowed books scores the subject's weight.
5. Seeds are excluded, removed books are dropped, and the top 10 are picked with a min-heap
   (ties go to the lower book id, so the order is fully defined).
6. Each result carries a **reason**: its single largest scoring contribution.

Private and shared lists are never read, so they cannot leak into another person's
recommendations.

### 5.11 Community analytics (FR13) — `getAnalytics` in `profile.js`

Counts only. No query returns a user id or name.

- **Most borrowed**: distinct borrowers per book in the last 90 days (distinct, so one
  keen reader cannot inflate it).
- **Most often on reading lists**: number of public lists containing the book.
- **Trends**: distinct borrowers per month and subject for six months. A cell is shown
  only when at least 3 different people contribute to it.

- **Top rated**: average review rating; a book appears once 3 different people have
  reviewed it.

Computed live on each request.

### 5.12 Notifications and email (FR8, ER8) — `notifications.js`

A notification row is written in the same transaction as the event (hold ready, hold
expired, added to a list), so the event cannot happen without it. It is visible in the
app immediately. A worker later sends it as email; each row is claimed with
`FOR UPDATE SKIP LOCKED` so several servers never send the same one twice. On failure the
error is stored and it is retried with exponential back-off (2, 4, 8, 16 minutes:
`next_attempt_at`), up to 5 attempts. The notification id is in the email text, so a rare
duplicate (worker crash after sending) is recognisable. An email failure never undoes a
reservation.

### 5.13 Error handling

`errorHandler` in `http.js` turns every failure into JSON of the form
`{ "error": { "code", "message", "fields"? } }`.

| Status | When |
|---|---|
| 400 | the request body is not valid JSON |
| 422 | invalid input (A5 4.2); `fields` maps field names to messages |
| 401 | not signed in, or account deactivated |
| 403 | signed in, but the role or list access does not allow it |
| 404 | missing, or deliberately hidden (someone else's hold, a list you cannot see) |
| 409 | a rule refused it: copy not available, already held, hold limit, duplicate ISBN, copies in use, duplicate review (ER10) |
| 429 | too many sign-in attempts, or posting to a discussion too quickly |
| 503 | the database aborted the transaction (deadlock); nothing was changed, retry |

Refused requests (403 and 404) are logged with the user id and path.

### 5.14 Book reviews (FR14, ER10) — `reviews.js`

- Any reader can rate a book 1 to 5 stars with optional text (up to 2,000 characters).
  The range is checked by the server (422) and by a CHECK constraint, never only in the
  browser.
- One review per reader per book (`UNIQUE (user_id, book_id)`); a second gets 409 "You
  already reviewed this book. Edit your review instead." with the existing review's id.
- Only the author edits; the author or a librarian deletes. Anyone else is told the review
  does not exist.
- The book page shows the average, a per-star histogram and the newest reviews, keyset-paged
  on `(created_at, id)`. The average is derived on every read, never stored. Reviews show
  the reviewer's name, never their email.

### 5.15 Discussion rooms on reading lists — `lists.js`

Each **public** list has a discussion room (polled every 5 seconds while open). Who can
read the room is exactly who can see the list, through the same `visibleTo()` rule, so
private and shared lists never have one, and a list made private takes its room with it.

| `chat_mode` | Who may post | What others see |
|---|---|---|
| `open` (default for ordinary lists) | anyone who can see the list | messages at once |
| `moderated` | anyone who can see the list | the owner's messages at once; everyone else's after the owner approves them |
| `off` | nobody | no room |

**Professors' course lists are regulated.** A list with a course code starts with the room
`off`; the professor may switch it to `moderated`, but never to `open`. This is enforced by
the service (422) and by a CHECK constraint (`course_list_chat_regulated`); adding a course
code to a list whose room was open switches the room off. In a moderated room the author
sees their own pending message marked "Awaiting approval", the owner sees a count of
pending messages with Approve / Remove buttons, and nobody else sees it.

Authors can delete their own messages; the list owner and administrators can remove any
message. Messages are 1 to 1,000 characters, and a reader can post at most 5 messages per
30 seconds in one room (429 after that).

### 5.16 The holdings register — `src/import/holdings.js`

`data/comp-sc-books.xlsx` is the library's register: one row per physical copy with
accession date, ISBN, author, title, Dewey call number and barcode (850 copies). The
importer reads it with a small built-in .xlsx reader (no new dependency) and:

- groups copies into **editions** by valid ISBN (else title + author + call number) and
  editions into **books** by normalised title and author surname. One ISBN always lands in
  one book even when rows spell the author differently ("Cormen, Thomas H." / "Cormen
  Thomas"). Result: 541 books, 571 editions, 850 copies, real barcodes kept;
- cleans messy cells: several ISBNs or notes in one cell ("9780123848697 (pbk.)",
  "a | b | c") give the first ISBN with a valid check digit; "Surname, Given" becomes
  "Given Surname"; cataloguing punctuation is trimmed from titles; "0000-00-00" dates
  become unknown;
- derives **subjects from the Dewey number** (e.g. 005.133 Programming Languages, 005.74
  Databases and Data, 006.31 AI and Machine Learning), all under "Computer Science";
- leaves the 16 books whose rows have no author as `NEEDS_REVIEW`, hidden from search and
  listed on the librarian desk until someone adds the author.

### 5.17 Covers and missing details from Google Books — `src/services/enrich.js`

The register has no covers, years, publishers or descriptions. With a Google Books API
key (`GOOGLE_BOOKS_API_KEY`; the API is free, about 1,000 lookups a day) each edition is
looked up by ISBN:

- **Cover**: Google's cover image is downloaded and stored like an uploaded cover (same
  JPEG/PNG and 2 MB checks, a `cover_image` row with source `books.google.com`), so
  readers' browsers never contact Google. Editions without an ISBN get a title + author
  search, used for the cover only and only when the titles match. If Google has no image,
  Open Library is tried.
- **Details**: only empty fields are filled (year, publisher, description, and authors
  when a book has none, which also moves it out of "Needs review"). Nothing a librarian
  entered is overwritten.
- Every attempt is logged in `audit_log` (`edition.enrich`), so the bulk run never looks
  the same edition up twice.

Run it for everything with `npm run enrich:google` (`-- --limit 200` to cap it), or for
one book from its page: Librarian tools > "Fill in from Google Books".

---

## 6. Data model

Defined in `migrations/001_schema.sql`.

```
author --< book_author >-- book --< book_subject >-- subject
                            |
                            +--< edition --< copy --< loan >-- users
                            |       |
                            |       +--< hold >-- users
                            |
                            +--< list_entry >-- reading_list --< list_contributor >-- users
```

Supporting tables: `loan_policy`, `wishlist_item`, `user_interest`, `list_bookmark`,
`list_activity`, `notification`, `audit_log`, `schema_migrations`, and from A5
(`migrations/002_a5_changes.sql`): `app_session`, `cover_image`, `review`, `list_message`.
New columns: `edition.call_number`, `edition.cover_image_id`, `copy.accessioned_on`,
`list_entry.required`, `reading_list.chat_mode`, `notification.next_attempt_at`.

Constraints that enforce the rules independently of the application:

| Constraint | Guarantees |
|---|---|
| unique index on `loan(copy_id)` where `returned_at IS NULL` | a copy is never on loan to two people |
| exclusion constraint on `hold(edition_id, queue_position)` where WAITING | no two waiting holds share a position |
| unique index on `hold(user_id, edition_id)` where WAITING or READY | one active hold per user per edition |
| unique index on `hold(reserved_copy_id)` where READY | a copy is reserved for one person at most |
| check: `status = 'WAITING'` exactly when `queue_position` is not null | only waiting holds occupy the queue |
| unique `edition.isbn`, unique `copy.barcode`, unique `users.email` | no exact duplicates |
| primary key `list_entry(list_id, book_id)` | a book appears once per list |
| `review`: CHECK rating 1..5, CHECK length(body) <= 2000, UNIQUE (user_id, book_id) | valid ratings, one review per reader per book (ER10) |
| `reading_list`: CHECK `course_code IS NULL OR chat_mode <> 'open'` | a course list's discussion is off or moderated |
| `cover_image`: CHECK type JPEG/PNG, size <= 2 MB, UNIQUE object_key | cover metadata matches what storage accepts (ER6) |

Indexes that serve the main queries: GIN on `edition.search_doc` (text search), trigram
GIN on `book.title` (duplicate detection), partial index on available copies
(availability counts), `hold(edition_id, status, queue_position)` (queue operations),
partial index on open loans by due date (overdue report).

---

## 7. API reference

All under `/api`, JSON in and out, session cookie required unless noted. Non-GET requests
need the header `X-Requested-With`.

| Method and path | Who | Purpose |
|---|---|---|
| POST `/auth/register`, `/auth/login`, `/auth/logout`; GET `/auth/me` | anyone | accounts and session |
| GET `/catalogue?q=&author=&subject=&year_from=&year_to=&available=&cursor=&limit=` | member | search |
| GET `/subjects` | member | subject list |
| GET `/books/:id` | member | book page; librarians also see copies and who has them |
| POST `/editions/:id/holds` | member | place a hold |
| DELETE `/holds/:id` | member (own) | cancel a hold |
| GET `/books/:id/reviews?cursor=&limit=`; POST `/books/:id/reviews` | member | read, write reviews |
| PATCH `/reviews/:id`; DELETE `/reviews/:id` | author (delete: author or librarian) | edit, delete a review |
| GET `/profile`; PUT `/profile/interests` | member | own reading profile |
| PUT, DELETE `/wishlist/:bookId` | member | wishlist |
| GET `/recommendations`; GET `/analytics` | member | discovery |
| GET `/notifications`; POST `/notifications/read` | member | in-app notifications |
| GET `/lists?scope=public\|mine\|shared\|bookmarked&q=&course=&sort=recent\|bookmarks\|title\|course`; POST `/lists` | member | browse, create |
| GET, PATCH, DELETE `/lists/:id` | per list permissions | read, edit, delete |
| POST `/lists/:id/entries`; PATCH, DELETE `/lists/:id/entries/:bookId`; PUT `/lists/:id/entries/order` | owner, editor | list contents, required flag, notes |
| GET `/lists/:id/messages?before=&limit=`; POST `/lists/:id/messages` | anyone who can view a public list | discussion room |
| POST `/lists/:id/messages/:messageId/approve` | list owner, admin | approve a pending message |
| POST `/lists/:id/messages/:messageId/remove` | author, list owner, admin | remove a message |
| POST `/lists/:id/contributors`; DELETE `/lists/:id/contributors/:userId` | owner (or self, to leave) | sharing |
| PUT, DELETE `/lists/:id/bookmark` | anyone who can view | bookmark |
| POST `/books`; PATCH `/books/:id`; POST `/books/:id/editions` | librarian | catalogue |
| PATCH, DELETE `/editions/:id`; POST `/editions/:id/copies`; DELETE `/copies/:id` | librarian | catalogue |
| POST `/editions/:id/cover/upload-url`, `/editions/:id/cover/confirm` | librarian | cover upload |
| POST `/editions/:id/enrich` | librarian | cover and missing details from Google Books |
| POST `/catalogue/import`; GET `/catalogue/review` | librarian | Open Library import, incomplete records |
| POST `/loans/checkout`, `/loans/return`; GET `/loans/overdue`, `/loans/open`, `/borrowers?q=` | librarian | the desk |
| GET, POST `/admin/users`; PATCH `/admin/users/:id`; POST `/admin/lists/:id/reassign` | admin | accounts |

Outside `/api`: `GET /healthz` (load balancer health check) and `POST /internal/jobs/run`
(scheduled jobs; needs the `x-jobs-token` header).

---

## 8. Tests and what they prove

`npm test` runs 78 tests against a real PostgreSQL database (`ashoka_library_test`, created
automatically next to the development one). All 78 pass. They follow the verification plan
in A4 section 4.4, plus the A5 additions.

| A4 plan item | Test file | What is checked |
|---|---|---|
| FR1 role access | `api.test.js` | 21 endpoints x 6 roles + signed-out, each compared with the expected allow/deny; role change effective on next request; forged cookie; CSRF header; registration and login rules |
| FR2 search | `catalogue.test.js` | known data, 9 filter combinations each returning exactly the expected editions; invalid ranges; pagination with a row inserted mid-way: nothing skipped or repeated |
| FR3 catalogue | `catalogue.test.js` | ISBN check digits; exact and probable duplicates; soft delete blocked while on loan or reserved; incomplete records hidden |
| FR4 checkout, return | `circulation.test.js` | state transitions; **two simultaneous checkouts of the last copy, exactly one succeeds** (5 rounds); the database alone refuses a second open loan; role-based due dates |
| FR5 overdue | `circulation.test.js` | computed from dates, sorted by days overdue |
| FR6, FR7 holds | `holds.test.js` | the hand-worked example (A, B, C hold; B cancels; positions 1, 2); every rejection reason; five-hold limit; simultaneous holds get 1 and 2 |
| FR8 fulfilment | `holds.test.js` | return with a queue reserves for the first reader for 48 h and notifies; expiry with a test clock promotes the next reader, then frees the copy |
| FR10 sharing | `lists.test.js` | owner, editor, viewer and stranger each try view, add, rename, change visibility and invite, on private, shared and public lists, including by direct URL |
| FR11, FR13 privacy | `api.test.js` | profiles show only the caller's activity; analytics contain no names or emails; a trend cell appears only at 3 distinct borrowers |
| FR12 recommendations | `recommendations.test.js` | a hand-computed scoring example; end to end with a known top result; borrowed, wishlisted and private-list books never appear |
| ER6 covers | `api.test.js` | full upload flow; wrong type, oversize, tampered link, another edition's upload and a non-image file are all refused |
| ER8 email | `holds.test.js` | a failing mailer leaves the reservation in place, backs off before retrying, and stops after 5 attempts |
| A5 S8 sessions | `api.test.js` | the cookie is opaque, only its hash is stored, and it stops working after sign-out |
| A5 S7 covers | `api.test.js` | metadata, SHA-256 and uploader land in `cover_image` |
| A5 S2 | `circulation.test.js` | renewal is gone (no function, no column) |
| FR14, ER10, T14 reviews | `reviews.test.js` | ratings 0 and 6 refused (422), 1 and 5 accepted, duplicate 409 "edit instead"; database CHECK and UNIQUE as a second line; derived average; author-only edit; librarian removal; keyset paging; top-rated threshold of 3 |
| Discussion rooms | `discussion.test.js` | open room on public lists; none on private/shared (stranger gets the same 404 as a missing list); course lists off by default, never open (service and database), moderated posts hidden until approved; moderation rights; validation; flood limit; paging |
| A5 S9 required flag, 6.4 sorting | `discussion.test.js` | owners/editors only; title and course-code sort orders |
| Google Books | `enrich.test.js` | fills only empty fields; never overwrites; covers stored locally from an ISBN match, or from a strict title match without touching metadata; librarian-only; clear error with no key; bulk run never repeats a lookup |
| Holdings register | `holdings.test.js` | ISBN, author, title clean-up and Dewey subjects on real examples; grouping keeps one ISBN in one book; the real file loads one copy per row, is searchable, and a second import changes nothing |

Also checked by hand in a headless browser against the seeded data: sign-in, search with
filters, placing and cancelling a hold, checkout, a return that reserves for the next
reader, cover upload, the duplicate warning, list editing, the admin page, and one real
Open Library import. No JavaScript errors were reported. The `Dockerfile` image was also
built and started locally in production mode against the local database, and answered
`/healthz`; that checks the image, not AWS.

---

## 9. Differences from A4, and what is not done

Differences from the specification:

- **Azure to AWS.** A4's text mentions Azure in places while its architecture figure shows
  AWS. This build follows the figure: RDS, S3, CloudFront, SES, EventBridge, Secrets Manager.
- The table is called `users`, because `user` is a reserved word in SQL.
- A4 assumption 2 says loans last 14 days and FR4 says due dates are role-based. Both are
  kept by making it a table: 14 days for everyone except professors at 30. Edit
  `loan_policy` to change it.
- Mandatory fields for a new book are read as "title, an author, a year, and an ISBN or a
  publisher", which reconciles A4 Q4's two statements about required fields.
- Keyset pagination is used for catalogue search. The smaller list endpoints use
  `limit` and `offset`.

Not done, or not verified:

- **Nothing has been deployed to AWS and the AWS code paths are untested** (see section 4).
  The brief requires a cloud deployment, so this is the main remaining work.
- **The performance targets in A4 section 4.3 were not measured** (search under 500 ms at
  50,000 editions, 100 concurrent sessions). The indexes they rely on exist, but there is
  no load test.
- **Accessibility was built in but not audited.** Labels, alt text, focus outlines,
  keyboard-reachable controls and a status region are there; no WCAG 2.1 AA audit or
  screen-reader test was done.
- Nightly pre-computed analytics and PostgreSQL row-level security were both listed in A4
  as possible later improvements and are not implemented.
- Librarians cannot cancel a hold on a reader's behalf, and there is no screen for
  viewing the audit log or reassigning a list (the reassign API exists).
- Discussion rooms poll every 5 seconds rather than using WebSockets. That is ample for
  100 sessions and needs no extra infrastructure; it is not real-time to the second.
- The holdings register has no publication years or publishers, so year filters do not
  narrow imported books, and their covers are placeholders until a librarian uploads one
  or imports the ISBN from Open Library.
- A search made only of English stop words (for example "the") returns nothing.
- The local login limiter and the in-process job timers assume a single server. On AWS
  with several instances, use WAF and EventBridge as described in section 4.
- Sample data: the catalogue is the library's real Computer Science holdings register;
  every user, loan, hold, list, review and message is invented.

For the AI-SDLC log the brief asks for: this implementation was generated with Claude
Code from the brief and A4. The evidence that it works is the test suite and the manual
walkthrough above, both of which you can re-run; the team should read the code in
`src/services/` and be able to explain it before submitting.

---

## 10. Assignment 5 changes, and where they are

A5 (Technical Design, Testing and Development Plan) changed the scope and design. Each
change and where it lives:

| A5 item | What changed | Where |
|---|---|---|
| Product name | The application is **Ashoka CatalogIQ** | `public/index.html`, `public/app.js`, this README |
| S1 | One cloud provider: AWS | section 4 (unchanged from the build) |
| S2 | Loan renewal removed from version 1 | `circulation.js`, migration 002, `circulation.test.js` |
| S3 | Loan length from `loan_policy` by role, default 14 days | `circulation.js` (already so) |
| S4 | `queue_position` NULL unless WAITING; deferrable uniqueness | `001_schema.sql` (already so) |
| S5 | Owner only in `reading_list.owner_id`; contributors ignored on private lists | `lists.js` `visibleTo()` (already so) |
| S6 | Notifications written as outbox rows in the same transaction; retry schedule | `notifications.js`, `notification.next_attempt_at` |
| S7 | Cover metadata in a `cover_image` table, with SHA-256 and uploader | migration 002, `catalogue.js` `saveCover` |
| S8 | Opaque sessions backed by a table | migration 002 `app_session`, `auth.js` |
| S9 | Book reviews (FR14, ER10) and a required flag on list entries | `reviews.js`, `lists.js` `updateEntry`, migration 002 |
| 4.2 | Validation errors answer 422; ER10 answers 409 | `http.js` `badRequest`, `reviews.js` |
| 6.4 | Lists sortable by recency, bookmarks, title or course code | `lists.js` `browseLists` |
| 6.6 | Cover confirm hashes the stored bytes | `catalogue.js`, `storage.js` `read()` |
| 7 | T14 and the session, cover, renewal and review tests | `test/` (78 tests) |
| 9 | Screens: Search, Lists, Recommended, Dashboard, Profile, Librarian; search 300 ms after the last keystroke; "Available now. Ask at the library desk"; "Holds used: 3 of 5"; people ahead plus loan length instead of a date; messages beside the control that caused them; empty and loading states; one column and a menu button below 900 px, 44 px touch targets | `public/` |
| 13 obs. 1 | Notification id in each email, so duplicates are recognisable | `notifications.js` |

Beyond A5, added at the team's request:

- **Discussion rooms on public reading lists**, absent by default and only ever moderated
  on professors' course lists (section 5.15).
- **The holdings register as the catalogue** (section 5.16).

Not taken from A5: the A5 stack table proposes Python/FastAPI/SQLAlchemy and a React
SPA. This build stays on Node.js/Express with a framework-free client, which already
implements the same API contract, transactions and lock order and has a passing test
suite; a rewrite would add risk without changing behaviour. The A5 design (functional
core, explicit lock order, one permission predicate, derived availability) is followed
in the existing modules.

---

## 11. Running it on a single Ubuntu VM

Besides the AWS plan in section 4, the app runs on one small Ubuntu 24.04 server (it is
deployed this way for the demonstration). Files are in `deploy/vm/`.

| Piece | How |
|---|---|
| Node.js 22 | official tarball in `/opt/node` (checksum verified), linked into `/usr/local/bin` |
| PostgreSQL 16 | Ubuntu package, listening on localhost only; role `catalogiq`, database `ashoka_catalogiq` |
| App | `/home/hosting/ashoka-catalogiq`, owned by and run as the unprivileged `hosting` user |
| Settings | `/home/hosting/ashoka-catalogiq/.env` (mode 600), written by `setup-db.sh` with random DB password, session secret and demo password (`SEED_PASSWORD`) |
| Process | systemd unit `ashoka-catalogiq.service` (restarts on failure, read-only system, writes only to `var/`) |
| Web | nginx on port 80 proxying to 127.0.0.1:3000 |
| Memory | a 1 GB swap file, because the server has 512 MB of RAM |

First install, as root: install `postgresql-16 nginx`, Node 22, run `deploy/vm/setup-db.sh`;
then as `hosting` in the app folder: `npm ci --omit=dev`,
`node --env-file=.env src/migrate.js`, `node --env-file=.env src/seed.js`; then install the
unit and the nginx site and `systemctl enable --now ashoka-catalogiq`.

Updating: copy the new code into the folder (keep `.env` and `var/`), then as `hosting`
run `npm ci --omit=dev` and `node --env-file=.env src/migrate.js`, and as root
`systemctl restart ashoka-catalogiq`. Logs: `journalctl -u ashoka-catalogiq`.

It is served over plain HTTP (`SECURE_COOKIES=false`) because there is no domain yet. With
a domain, add a certificate (for example `certbot --nginx`) and remove `SECURE_COOKIES`.
Email is printed to the journal (`MAIL_DRIVER=console`) and covers are stored on the
server's disk (`STORAGE_DRIVER=local`). `GOOGLE_BOOKS_API_KEY` in `.env` enables covers
and details from Google Books; run `node --env-file=.env src/services/enrich.js` as
`hosting` after loading new holdings.

