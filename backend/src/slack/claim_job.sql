WITH c AS (SELECT id FROM slack_import_jobs
WHERE status IN ('analyzing','importing','fetching_files') {filter} AND available_at<=now() AND (storage_scope IS NULL OR storage_scope=split_part($1,':',2))
AND (lease_until IS NULL OR lease_until<now()) AND attempts<{MAX_ATTEMPTS}
ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
UPDATE {jobs} j SET attempts=j.attempts+1,lease_until=now()+{LEASE_SQL},
lease_token=$1,updated_at=now() FROM c WHERE j.id=c.id
RETURNING json_build_object('id',j.id,'status',j.status,'storage_key',j.storage_key,'file_size',j.file_size,
'team_id',j.team_id,'mappings',j.mappings,'created_by',j.created_by,
'attempts',j.attempts,'token',j.lease_token)::text
