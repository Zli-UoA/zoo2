CREATE FUNCTION mask_mention_urls(content text) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
  chars text[] := string_to_array(content, NULL);
  n integer := cardinality(chars);
  closing text[] := '{}';
  depth integer;
  url_end integer := 0;
  ch text;
BEGIN
  -- 検索用。通知の mention_url_len と同じ範囲の @ を隠す。本文や Bot の is_mention は変更しない。
  FOR i IN 1..n LOOP
    IF i <= url_end THEN
      IF chars[i] = '@' THEN chars[i] := '/'; END IF;
    -- 可変長配列のスライスは先頭から位置を探し直す。展開済みの各要素を直接読む。
    ELSIF chars[i] IN ('h','H') AND chars[i+1] IN ('t','T')
        AND chars[i+2] IN ('t','T') AND chars[i+3] IN ('p','P')
        AND ((chars[i+4] = ':' AND chars[i+5] = '/' AND chars[i+6] = '/')
          OR (chars[i+4] IN ('s','S') AND chars[i+5] = ':' AND chars[i+6] = '/' AND chars[i+7] = '/')) THEN
      depth := 0;
      url_end := i - 1;
      FOR j IN i..n LOOP
        -- url_end は最後に括弧が釣り合った位置。最初の開き括弧から 1,024 文字を越えて探さない。
        EXIT WHEN j - (url_end + 1) > 1024;
        ch := chars[j];
        IF ch IN ('(', '[') THEN
          depth := depth + 1;
          closing[depth] := CASE ch WHEN '(' THEN ')' ELSE ']' END;
        ELSIF ch IN (')', ']') THEN
          EXIT WHEN depth = 0 OR closing[depth] <> ch;
          depth := depth - 1;
        ELSE
          EXIT WHEN ch COLLATE "C" !~ '^[a-zA-Z0-9._,/:%#@$&?!~=+-]$';
        END IF;
        IF depth = 0 THEN url_end := j; END IF;
      END LOOP;
    END IF;
  END LOOP;
  RETURN array_to_string(chars, '');
END;
$$;
