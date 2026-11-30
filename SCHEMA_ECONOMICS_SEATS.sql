-- Adding and removing seats in the staffing plan.
--
-- Applied to production 2026-11-30.
--
-- Until now the plan's SIZE could only be changed in SQL (see the header of
-- netlify/functions/economics.js, "NO CREATE, NO DELETE"). That kept the plan
-- from being emptied by a careless save, but it also meant a new hire could only
-- ever appear under "Not in any seat" — real, unbudgeted cost — until somebody
-- wrote SQL. The Manufacturing Costs page now adds and removes seats, ONE AT A
-- TIME, through the two functions below.
--
-- Why functions and not two PostgREST calls: a seat's `num` is the plan's order,
-- and inserting or removing one shifts every seat after it. Doing that as an
-- insert plus N patches from the app could leave the plan half-renumbered on a
-- failure. Here the shift, the insert/delete and the history row are one
-- transaction.
--
-- Guard rails:
--   * removal refuses a seat that has somebody in it — vacate it first, which is
--     itself a recorded change;
--   * both write an economics_history row, field 'seat', so the trail shows the
--     plan's size changing alongside its assignments and position rates;
--   * EXECUTE is revoked from anon/authenticated (functions are executable by
--     PUBLIC by default); only the service role the Netlify functions use can
--     call them.

ALTER TABLE public.economics_history DROP CONSTRAINT IF EXISTS economics_history_field_check;
ALTER TABLE public.economics_history ADD CONSTRAINT economics_history_field_check
  CHECK (field = ANY (ARRAY['max_wage'::text, 'employee_id'::text, 'seat'::text]));

-- Add a seat at the END of its section (or at the end of the plan for a new
-- section). Returns the new row.
CREATE OR REPLACE FUNCTION public.economics_add_seat(
  p_section text, p_seat text, p_max_wage numeric, p_changed_by text
) RETURNS public.economics
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_after integer;
  v_row   public.economics;
BEGIN
  IF coalesce(trim(p_section), '') = '' OR coalesce(trim(p_seat), '') = '' THEN
    RAISE EXCEPTION 'economics_add_seat: section and seat are required';
  END IF;

  SELECT max(num) INTO v_after FROM economics WHERE section = trim(p_section);
  IF v_after IS NULL THEN
    SELECT coalesce(max(num), 0) INTO v_after FROM economics;
  END IF;

  UPDATE economics SET num = num + 1, updated_at = now() WHERE num > v_after;

  INSERT INTO economics (num, section, seat, max_wage)
  VALUES (v_after + 1, trim(p_section), trim(p_seat), p_max_wage)
  RETURNING * INTO v_row;

  INSERT INTO economics_history (seat_id, seat_num, seat_section, seat_title, field,
                                 previous_value, new_value, previous_display, new_display, changed_by)
  VALUES (v_row.id, v_row.num, v_row.section, v_row.seat, 'seat',
          NULL, 'added', NULL, 'Seat added', p_changed_by);

  RETURN v_row;
END;
$$;

-- Remove a VACANT seat and close the gap in the numbering. Returns the removed
-- row as it was.
CREATE OR REPLACE FUNCTION public.economics_remove_seat(
  p_id uuid, p_changed_by text
) RETURNS public.economics
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_row public.economics;
BEGIN
  SELECT * INTO v_row FROM economics WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'economics_remove_seat: no seat with that id';
  END IF;
  IF v_row.employee_id IS NOT NULL THEN
    RAISE EXCEPTION 'economics_remove_seat: the seat is occupied — vacate it first';
  END IF;

  -- History first, while the seat still exists; the FK is ON DELETE SET NULL,
  -- and the snapshot columns keep the row meaningful afterwards.
  INSERT INTO economics_history (seat_id, seat_num, seat_section, seat_title, field,
                                 previous_value, new_value, previous_display, new_display, changed_by)
  VALUES (v_row.id, v_row.num, v_row.section, v_row.seat, 'seat',
          'present', NULL, 'Seat', 'Seat removed', p_changed_by);

  DELETE FROM economics WHERE id = p_id;
  UPDATE economics SET num = num - 1, updated_at = now() WHERE num > v_row.num;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.economics_add_seat(text, text, numeric, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.economics_remove_seat(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.economics_add_seat(text, text, numeric, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.economics_remove_seat(uuid, text) TO service_role;
