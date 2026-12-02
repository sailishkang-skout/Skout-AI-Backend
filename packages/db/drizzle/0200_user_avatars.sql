-- Profile photos. Kept off "users" so the many queries that read whole user rows never carry an image.
CREATE TABLE IF NOT EXISTS "user_avatars" (
  "user_id" uuid PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "mime_type" text NOT NULL,
  "image" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_avatars_mime_type_check" CHECK ("mime_type" IN ('image/png', 'image/jpeg', 'image/webp'))
);
