-- Ashoka CatalogIQ: schema changes from Assignment 5 (A5), plus the list
-- discussion room and the fields needed to load the library's own holdings
-- list ("Comp. Sc. Books.xlsx").
--
--   S2   loan renewal is out of version 1      -> renewed_count dropped
--   S7   cover metadata moves to cover_image    -> edition.cover_image_id
--   S8   opaque sessions backed by a table      -> app_session
--   S9   reviews (FR14, ER10) + required flag   -> review, list_entry.required
--   N4   notification outbox retry schedule     -> notification.next_attempt_at
--   new  discussion room on public lists        -> list_message, reading_list.chat_mode
--   data call number / accession date of the library's holdings

-- ------------------------------------------------------------ S8 sessions
-- Only the SHA-256 of the cookie token is stored, so a database leak does
-- not hand out live sessions. Deleting the row signs the browser out.
CREATE TABLE app_session (
    token_hash  char(64)    PRIMARY KEY,
    user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL
);
CREATE INDEX app_session_user ON app_session (user_id);
CREATE INDEX app_session_expiry ON app_session (expires_at);

-- --------------------------------------------------------- S7 cover_image
CREATE TABLE cover_image (
    id             uuid        PRIMARY KEY,
    edition_id     bigint      NOT NULL REFERENCES edition (id),
    object_key     text        NOT NULL UNIQUE,
    content_type   text        NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
    size_bytes     int         NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 2097152),
    content_sha256 char(64),
    source         text,
    licence        text,
    uploaded_by    bigint      REFERENCES users (id),
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cover_image_edition ON cover_image (edition_id);

ALTER TABLE edition ADD COLUMN cover_image_id uuid REFERENCES cover_image (id);

-- Carry existing covers across (gen_random_uuid is built into PostgreSQL 13+).
WITH moved AS (
    INSERT INTO cover_image (id, edition_id, object_key, content_type, size_bytes, source, licence)
    SELECT gen_random_uuid(), id, cover_key, COALESCE(cover_type, 'image/jpeg'), COALESCE(cover_size, 1), cover_source, cover_licence
      FROM edition WHERE cover_key IS NOT NULL
    RETURNING id, edition_id
)
UPDATE edition e SET cover_image_id = moved.id FROM moved WHERE moved.edition_id = e.id;

ALTER TABLE edition
    DROP COLUMN cover_key, DROP COLUMN cover_type, DROP COLUMN cover_size,
    DROP COLUMN cover_source, DROP COLUMN cover_licence;

-- -------------------------------------------- holdings data (spreadsheet)
-- Dewey call number of the edition on the shelf, e.g. "005.133 KER-C".
ALTER TABLE edition ADD COLUMN call_number text;
-- When this physical copy entered the collection (accession register).
ALTER TABLE copy ADD COLUMN accessioned_on date;

-- ------------------------------------------------------- S2 no renewals
ALTER TABLE loan DROP COLUMN renewed_count;

-- -------------------------------------------- S9 reviews (FR14, ER10)
-- Average rating is derived on read, never stored.
CREATE TABLE review (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id    bigint      NOT NULL REFERENCES users (id),
    book_id    bigint      NOT NULL REFERENCES book (id),
    rating     smallint    NOT NULL CHECK (rating BETWEEN 1 AND 5),
    body       text        NOT NULL DEFAULT '' CHECK (length(body) <= 2000),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, book_id)
);
CREATE INDEX review_by_book ON review (book_id, created_at DESC, id DESC);

-- ------------------------------------------- S9 required flag on entries
ALTER TABLE list_entry ADD COLUMN required boolean NOT NULL DEFAULT false;

-- -------------------------------------------- N4 notification retry plan
ALTER TABLE notification ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
DROP INDEX IF EXISTS notification_unsent;
CREATE INDEX notification_pending ON notification (next_attempt_at) WHERE sent_at IS NULL;

-- ----------------------------------------- discussion room on public lists
-- open       anyone who can see the (public) list may post
-- moderated  posts by people other than the owner wait for the owner's approval
-- off        no discussion room
-- A list with a course code (a professor's course list) is created with
-- chat 'off'; the professor can switch it to 'moderated' but never to 'open'.
ALTER TABLE reading_list ADD COLUMN chat_mode text NOT NULL DEFAULT 'open'
    CHECK (chat_mode IN ('open', 'moderated', 'off'));
UPDATE reading_list SET chat_mode = 'off' WHERE course_code IS NOT NULL;
ALTER TABLE reading_list ADD CONSTRAINT course_list_chat_regulated
    CHECK (course_code IS NULL OR chat_mode <> 'open');

CREATE TABLE list_message (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    list_id     bigint      NOT NULL REFERENCES reading_list (id) ON DELETE CASCADE,
    user_id     bigint      NOT NULL REFERENCES users (id),
    body        text        NOT NULL CHECK (btrim(body) <> '' AND length(body) <= 1000),
    status      text        NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'pending', 'removed')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    moderated_by bigint     REFERENCES users (id),
    moderated_at timestamptz
);
CREATE INDEX list_message_by_list ON list_message (list_id, id);
CREATE INDEX list_message_by_user ON list_message (user_id, created_at DESC);
