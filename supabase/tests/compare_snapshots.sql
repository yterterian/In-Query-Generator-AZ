-- Fails if the metadata snapshots :'left_phase' and :'right_phase' differ.
-- psql variables are not expanded inside $$ blocks, so pass them as settings.
select set_config('test_meta.left_phase', :'left_phase', false) as left_set,
       set_config('test_meta.right_phase', :'right_phase', false) as right_set \gset ignored_

do $$
declare
  v_left text := current_setting('test_meta.left_phase');
  v_right text := current_setting('test_meta.right_phase');
  v_diff text;
begin
  select string_agg(direction || ': ' || item, E'\n' order by item) into v_diff
  from (
    (select 'only in ' || v_left as direction, item from test_meta.snapshot where phase = v_left
     except
     select 'only in ' || v_left, item from test_meta.snapshot where phase = v_right)
    union all
    (select 'only in ' || v_right, item from test_meta.snapshot where phase = v_right
     except
     select 'only in ' || v_right, item from test_meta.snapshot where phase = v_left)
  ) d;

  if v_diff is not null then
    raise exception E'Metadata differs between % and %:\n%', v_left, v_right, v_diff;
  end if;
  raise notice 'Metadata identical: % = %', v_left, v_right;
end
$$;
