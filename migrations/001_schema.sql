-- Ashoka Library: initial schema (Assignment 4, Section 7.1).
--
-- AWS-INTEGRATION [1: Amazon RDS for PostgreSQL]
-- This file runs unchanged against RDS PostgreSQL 16. pg_trgm is on the RDS
-- list of supported extensions, so CREATE EXTENSION works for the master user.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------- accounts
-- Named "users" because USER is a reserved word in SQL.
CREATE TABLE users (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email         text        NOT NULL UNIQUE CHECK (email = lower(email)),
    password_hash text        NOT NULL,
    name          text        NOT NULL CHECK (btrim(name) <> ''),
    role          text        NOT NULL DEFAULT 'student'
                  CHECK (role IN ('student', 'professor', 'researcher', 'staff', 'librarian', 'admin')),
    is_active     boolean     NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- Applies to new loans only: changing a row never rewrites existing due dates.
CREATE TABLE loan_policy (
    role      text PRIMARY KEY,
    loan_days int  NOT NULL CHECK (loan_days > 0)
);

-- --------------------------------------------------------------- catalogue
CREATE TABLE author (
    id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL UNIQUE CHECK (btrim(name) <> '')
);

CREATE TABLE subject (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name      text NOT NULL UNIQUE CHECK (btrim(name) <> ''),
    parent_id bigint REFERENCES subject (id)
);

-- A book is the work: lists, wishlists and recommendations point here.
CREATE TABLE book (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    title       text        NOT NULL CHECK (btrim(title) <> ''),
    description text        NOT NULL DEFAULT '',
    removed_at  timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX book_title_trgm ON book USING gin (lower(title) gin_trgm_ops);

CREATE TABLE book_author (
    book_id   bigint NOT NULL REFERENCES book (id) ON DELETE CASCADE,
    author_id bigint NOT NULL REFERENCES author (id),
    position  int    NOT NULL,
    PRIMARY KEY (book_id, author_id)
);
CREATE INDEX book_author_by_author ON book_author (author_id, book_id);

CREATE TABLE book_subject (
    book_id    bigint NOT NULL REFERENCES book (id) ON DELETE CASCADE,
    subject_id bigint NOT NULL REFERENCES subject (id),
    PRIMARY KEY (book_id, subject_id)
);
CREATE INDEX book_subject_by_subject ON book_subject (subject_id, book_id);

-- An edition is the catalogue entry users search; holds attach here.
CREATE TABLE edition (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    book_id       bigint      NOT NULL REFERENCES book (id),
    isbn          text        UNIQUE CHECK (isbn ~ '^[0-9]{13}$'),
    publisher     text,
    pub_year      int         CHECK (pub_year BETWEEN 1000 AND 2100),
    -- Object-storage key of the cover (S3 key in production); bytes never live here.
    cover_key     text,
    cover_type    text,
    cover_size    int,
    cover_source  text,
    cover_licence text,
    record_status text        NOT NULL DEFAULT 'ACTIVE' CHECK (record_status IN ('ACTIVE', 'NEEDS_REVIEW')),
    removed_at    timestamptz,
    -- Title (weight A) + author names (weight B), 'english' configuration; rebuilt in the same transaction as any edit.
    search_doc    tsvector    NOT NULL DEFAULT ''::tsvector,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX edition_search_doc ON edition USING gin (search_doc);
CREATE INDEX edition_pub_year ON edition (pub_year);
CREATE INDEX edition_book ON edition (book_id);

-- A copy is one physical item; loans attach here.
CREATE TABLE copy (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    edition_id bigint      NOT NULL REFERENCES edition (id),
    barcode    text        NOT NULL UNIQUE CHECK (btrim(barcode) <> ''),
    status     text        NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE', 'ON_LOAN', 'RESERVED')),
    removed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX copy_edition_status ON copy (edition_id, status);
CREATE INDEX copy_available ON copy (edition_id) WHERE status = 'AVAILABLE' AND removed_at IS NULL;

-- ------------------------------------------------------------- circulation
-- Loan rows are never deleted: open rows are current loans, closed rows are history.
CREATE TABLE loan (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    copy_id       bigint      NOT NULL REFERENCES copy (id),
    user_id       bigint      NOT NULL REFERENCES users (id),
    issued_by     bigint      REFERENCES users (id),
    borrowed_at   timestamptz NOT NULL DEFAULT now(),
    due_at        timestamptz NOT NULL,
    returned_at   timestamptz,
    renewed_count int         NOT NULL DEFAULT 0
);
-- A copy can never be issued to two users at once, whatever the application does.
CREATE UNIQUE INDEX loan_one_open_per_copy ON loan (copy_id) WHERE returned_at IS NULL;
CREATE INDEX loan_by_user ON loan (user_id, borrowed_at DESC);
CREATE INDEX loan_open_due ON loan (due_at) WHERE returned_at IS NULL;
CREATE INDEX loan_borrowed_at ON loan (borrowed_at);

CREATE TABLE hold (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id          bigint      NOT NULL REFERENCES users (id),
    edition_id       bigint      NOT NULL REFERENCES edition (id),
    status           text        NOT NULL DEFAULT 'WAITING'
                     CHECK (status IN ('WAITING', 'READY', 'FULFILLED', 'CANCELLED', 'EXPIRED')),
    queue_position   int         CHECK (queue_position >= 1),
    created_at       timestamptz NOT NULL DEFAULT now(),
    expires_at       timestamptz,
    reserved_copy_id bigint      REFERENCES copy (id),
    -- Only WAITING holds have a place in the queue.
    CHECK ((status = 'WAITING') = (queue_position IS NOT NULL)),
    CHECK (status <> 'READY' OR (reserved_copy_id IS NOT NULL AND expires_at IS NOT NULL)),
    -- Invariant I1 (no duplicate positions). Deferred so that "shift everyone up
    -- by one" can pass through intermediate states inside a transaction.
    CONSTRAINT hold_queue_position_unique
        EXCLUDE USING btree (edition_id WITH =, queue_position WITH =)
        WHERE (status = 'WAITING') DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX hold_one_active_per_user_edition ON hold (user_id, edition_id) WHERE status IN ('WAITING', 'READY');
CREATE UNIQUE INDEX hold_one_ready_per_copy ON hold (reserved_copy_id) WHERE status = 'READY';
CREATE INDEX hold_queue ON hold (edition_id, status, queue_position);
CREATE INDEX hold_by_user ON hold (user_id, status);
CREATE INDEX hold_ready_expiry ON hold (expires_at) WHERE status = 'READY';

-- ----------------------------------------------------------- reading lists
CREATE TABLE reading_list (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_id    bigint      NOT NULL REFERENCES users (id),
    title       text        NOT NULL CHECK (btrim(title) <> ''),
    description text        NOT NULL DEFAULT '',
    visibility  text        NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared', 'public')),
    course_code text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reading_list_owner ON reading_list (owner_id);
CREATE INDEX reading_list_public ON reading_list (updated_at DESC) WHERE visibility = 'public';

CREATE TABLE list_entry (
    list_id  bigint      NOT NULL REFERENCES reading_list (id) ON DELETE CASCADE,
    book_id  bigint      NOT NULL REFERENCES book (id),
    position int         NOT NULL,
    note     text        NOT NULL DEFAULT '',
    added_by bigint      NOT NULL REFERENCES users (id),
    added_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (list_id, book_id)
);
CREATE INDEX list_entry_by_book ON list_entry (book_id, list_id);

CREATE TABLE list_contributor (
    list_id bigint NOT NULL REFERENCES reading_list (id) ON DELETE CASCADE,
    user_id bigint NOT NULL REFERENCES users (id),
    role    text   NOT NULL CHECK (role IN ('editor', 'viewer')),
    PRIMARY KEY (list_id, user_id)
);
CREATE INDEX list_contributor_by_user ON list_contributor (user_id, list_id);

CREATE TABLE list_bookmark (
    user_id    bigint      NOT NULL REFERENCES users (id),
    list_id    bigint      NOT NULL REFERENCES reading_list (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, list_id)
);

-- History of list changes (the current state lives in list_entry / list_contributor).
CREATE TABLE list_activity (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    list_id    bigint      NOT NULL REFERENCES reading_list (id) ON DELETE CASCADE,
    user_id    bigint      NOT NULL REFERENCES users (id),
    action     text        NOT NULL,
    book_id    bigint      REFERENCES book (id),
    detail     text        NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX list_activity_by_list ON list_activity (list_id, created_at DESC);

-- ------------------------------------------------------ profile supporting
CREATE TABLE wishlist_item (
    user_id  bigint      NOT NULL REFERENCES users (id),
    book_id  bigint      NOT NULL REFERENCES book (id),
    added_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, book_id)
);

CREATE TABLE user_interest (
    user_id    bigint NOT NULL REFERENCES users (id),
    subject_id bigint NOT NULL REFERENCES subject (id),
    PRIMARY KEY (user_id, subject_id)
);

-- In-app notifications; the email worker fills sent_at (or bumps attempts).
CREATE TABLE notification (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id    bigint      NOT NULL REFERENCES users (id),
    kind       text        NOT NULL,
    title      text        NOT NULL,
    body       text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at    timestamptz,
    sent_at    timestamptz,
    attempts   int         NOT NULL DEFAULT 0,
    last_error text
);
CREATE INDEX notification_by_user ON notification (user_id, created_at DESC);
CREATE INDEX notification_unsent ON notification (id) WHERE sent_at IS NULL;

CREATE TABLE audit_log (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id   bigint      REFERENCES users (id),
    action     text        NOT NULL,
    entity     text        NOT NULL,
    entity_id  bigint,
    detail     jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_entity ON audit_log (entity, entity_id);

INSERT INTO loan_policy (role, loan_days) VALUES
    ('student', 14), ('researcher', 14), ('staff', 14), ('librarian', 14), ('admin', 14),
    ('professor', 30);
