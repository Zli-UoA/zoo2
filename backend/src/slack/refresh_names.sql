UPDATE slack_files SET in_content=($3::jsonb ? slack_file_id)
WHERE team_id=$1 AND message_id=$2
  AND in_content IS DISTINCT FROM ($3::jsonb ? slack_file_id)
