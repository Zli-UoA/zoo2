-- 本文・部品の候補を取り込み元単位で探す。名前の上限と末尾の点は rewrite_mentions に合わせる。
CREATE FUNCTION slack_mention_keys(text,text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT SET search_path=pg_catalog AS $$
  SELECT ARRAY(
    SELECT md5($1)||':'||rtrim(m[1],'.')
    FROM regexp_matches($2 COLLATE "C",'@([-A-Za-z0-9_.]{1,80})','g') m
  )
$$;
