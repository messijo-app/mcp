-- Previous complete UTC week. Leave the current, changing totals private.
SELECT week, action, NULLIF(next_action, '') AS followed_by, contributions
FROM weekly_usage
WHERE week = date('now', '-6 days', 'weekday 1', '-7 days')
ORDER BY contributions DESC, action, next_action;
