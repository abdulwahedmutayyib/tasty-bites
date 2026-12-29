ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS is_global BOOLEAN NOT NULL DEFAULT TRUE;

-- Existing rows assigned to branches were branch-specific before global status
-- was stored explicitly. Keep unassigned master rows global.
UPDATE menu_items m
SET is_global = FALSE
WHERE EXISTS (
  SELECT 1 FROM branch_menu_items bm WHERE bm.menu_item_id = m.id
);
