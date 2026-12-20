-- Safe to run on existing databases; uploaded image URLs remain optional.
-- Supply the APP_DB_USER role to psql with -v app_user="$APP_DB_USER".
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS image_url TEXT;
GRANT SELECT, INSERT, UPDATE ON TABLE menu_items TO :"app_user";
