-- Lets a gist index hold the cabin id next to the date range.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE cabins (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  region text not null,
  summary text not null,
  description text not null,
  guests integer not null check (guests > 0),
  bedrooms integer not null check (bedrooms > 0),
  altitude integer not null,
  price_per_night integer not null check (price_per_night > 0),
  amenities text[] not null default '{}',
  is_published boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

CREATE TABLE bookings (
  id uuid primary key default gen_random_uuid(),
  cabin_id uuid not null references cabins (id),
  user_id uuid not null references users (id),
  check_in date not null,
  check_out date not null,
  guests integer not null check (guests > 0),
  total_price integer not null check (total_price > 0),
  status text not null default 'confirmed' check (status in ('confirmed', 'cancelled')),
  reminder_sent_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  check (check_out > check_in),
  -- The database makes double bookings impossible, also when two people
  -- press "Book" at the same time.
  constraint bookings_no_overlap exclude using gist (
    cabin_id with =,
    daterange(check_in, check_out) with &&
  ) where (status = 'confirmed')
);

CREATE INDEX bookings_user_id ON bookings (user_id);

CREATE TABLE reviews (
  id uuid primary key default gen_random_uuid(),
  cabin_id uuid not null references cabins (id) on delete cascade,
  booking_id uuid not null unique references bookings (id) on delete cascade,
  user_id uuid not null references users (id),
  rating integer not null check (rating between 1 and 5),
  title text not null,
  content text not null,
  created_at timestamptz not null default now()
);

CREATE INDEX reviews_cabin_id ON reviews (cabin_id);

-- ROLLBACK --

DROP TABLE reviews;
DROP TABLE bookings;
DROP TABLE cabins;
