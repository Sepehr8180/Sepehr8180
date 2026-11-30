# Workout data migration

Workout reads and writes Supabase through the `workout-data` Edge Function. The app uses a private device link in place of an email account. The new web client sends writes to the Edge Function, which updates Supabase. Only the server uses Firebase; the historical import and the manual backup are its two Firebase operations.

## Configure the deployment

1. Apply the included Supabase migration and deploy `workout-data` with JWT gateway verification disabled. The function verifies the private device key itself before allowing any operation. The database tables and RPCs are restricted to the server role.
2. In Google Cloud, use a dedicated service account for the Firebase project connected to this app with the Cloud Datastore User role (`roles/datastore.user`). Store the service account JSON as a Supabase Edge Function secret named `WORKOUT_FIREBASE_SERVICE_ACCOUNT`. Keep the JSON in secret storage. In Firestore Security Rules, verify that client access to `supabase_backups/{snapshotId}/{document=**}` is denied. A permissive overlapping rule also grants access and must be narrowed. Preserve the rules needed by the old app until cutover.
3. Run the following once in the Supabase SQL Editor. Keep the returned device key in your password manager. An empty result means a key was already configured.

```sql
with key_material as materialized (
  select replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') as device_key
),
installed as (
  insert into public.workout_state (access_key_hash)
  select sha256(convert_to(device_key, 'UTF8')) from key_material
  on conflict (singleton) do nothing
  returning singleton
)
select device_key from key_material cross join installed;
```

4. Pause writes from the old app and close its open tabs. On a preview of the new version, append `#workout-key=` followed by the generated key to the page URL and open it. The app saves the key in that browser and removes it from the address bar. Use **Import existing Firebase data**. If a private preview is unavailable, the same operation can be run from a trusted shell before publishing the new version:

```powershell
$workoutKey = Read-Host 'Workout device key' -MaskInput
Invoke-RestMethod -Method Post -Uri 'https://ahhimyiylttpuficibut.supabase.co/functions/v1/workout-data' `
  -Headers @{ 'X-Workout-Key' = $workoutKey } -ContentType 'application/json' -Body '{"action":"import"}'
Remove-Variable workoutKey
```

5. Verify the returned document counts against Firestore. Supabase verifies the migrated documents against the Firestore snapshot before committing the import and recording completion. Open the new site and check historical dates, workouts, weights, and PRs. Deploy the new version after verification. Close old clients and restrict their Firestore write access so subsequent changes go to Supabase.

## Manual backup

Use **Back up to Firebase** inside Workout. Each run reads a single Supabase snapshot and writes a separate version under `supabase_backups/{snapshotId}` with `daily_logs` and `totals` subcollections. A complete version has a parent manifest with a timestamp, schema version, and counts. Use only snapshots with that manifest. To restore, copy those two subcollections into the corresponding application collections in a separate recovery database, preserving document IDs. The original Firestore collections and prior backups are retained.
