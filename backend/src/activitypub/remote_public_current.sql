NOT EXISTS(
  SELECT 1 FROM apub_quote_originals q
  WHERE q.id=p.id AND q.actor_id=p.actor_id AND (
    q.updated_at>p.updated_at OR (q.updated_at=p.updated_at AND NOT q.superseded_by_public)
  ) OFFSET 0
)
