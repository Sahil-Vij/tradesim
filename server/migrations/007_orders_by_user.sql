-- GET /api/orders lists a user's orders newest first and pages with ?before=<id>, so it reads
-- them by (user_id, id). Ids come from one sequence, so they already run in the order orders
-- were placed, and unlike created_at they never tie.
CREATE INDEX orders_user_id_id_idx ON orders (user_id, id DESC);
