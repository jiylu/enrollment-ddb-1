# Global Failure and Recovery Test Results

## Summary

| Case ID | Scenario | Runs | Passed | Mean ms | Replayed | Undone | Final Outbox | Final Status |
|---|---|---:|---:|---:|---:|---:|---:|---|
| FR-01 | Fragment -> Central write failure | 3 | 3/3 | 89.65 | 2 | 0 | 0 | synced |
| FR-02 | Central node (Node 1) failure and recovery | 3 | 3/3 | 112.08 | 3 | 0 | 0 | synced |
| FR-03 | Central -> Fragment write failure | 3 | 3/3 | 64.88 | 2 | 0 | 0 | synced |
| FR-04 | Fragment node (Node 2) failure with concurrent enlistments | 3 | 3/3 | 86.34 | 3 | 0 | 0 | synced |
| FR-05 | Mid-transaction crash before commit (Undo & checkpoint) | 3 | 3/3 | 50.41 | 0 | 2 | 0 | synced |
| FR-06 | Real MySQL process shutdown and restart (Node 3) | 3 | 3/3 | 6375.39 | 1 | 0 | 0 | synced |

## Per-Run Measurements

| Test ID | Duration ms | Pre-Recovery State | Outbox Before | Replayed | Undone | Outbox After | Final Status | Result |
|---|---:|---|---:|---:|---:|---:|---|---|
| FR-01-T1 | 142.75 | out_of_sync (N1 15/40 G301, N2 16/40 G305-T1) | 2 | 2 | 0 | 0 | synced | PASS |
| FR-02-T1 | 126.86 | health 503, degraded [2,3], #251 & G402-T1 queued | 3 | 3 | 0 | 0 | synced | PASS |
| FR-03-T1 | 83.48 | 1-2 synced, 1-3 out_of_sync (N1 21/35 G410-T1, N3 20/35 G401) | 2 | 2 | 0 | 0 | synced | PASS |
| FR-04-T1 | 111.09 | health 503, partial (N1 #201=17/40, N2 15/40) | 3 | 3 | 0 | 0 | synced | PASS |
| FR-05-T1 | 43.10 | 503/503, mid-cp 2 active (#201=16, #291 dirty) | 0 | 0 | 2 | 0 | synced | PASS |
| FR-06-T1 | 5026.41 | 503 ECONNREFUSED, early recover 503, N3 stale 20/35 | 1 | 1 | 0 | 0 | synced | PASS |
| FR-01-T2 | 61.55 | out_of_sync (N1 15/40 G301, N2 16/40 G305-T2) | 2 | 2 | 0 | 0 | synced | PASS |
| FR-02-T2 | 91.07 | health 503, degraded [2,3], #252 & G402-T2 queued | 3 | 3 | 0 | 0 | synced | PASS |
| FR-03-T2 | 58.86 | 1-2 synced, 1-3 out_of_sync (N1 21/35 G410-T2, N3 20/35 G401) | 2 | 2 | 0 | 0 | synced | PASS |
| FR-04-T2 | 82.14 | health 503, partial (N1 #201=17/40, N2 15/40) | 3 | 3 | 0 | 0 | synced | PASS |
| FR-05-T2 | 64.64 | 503/503, mid-cp 2 active (#201=16, #292 dirty) | 0 | 0 | 2 | 0 | synced | PASS |
| FR-06-T2 | 3654.58 | 503 ECONNREFUSED, early recover 503, N3 stale 20/35 | 1 | 1 | 0 | 0 | synced | PASS |
| FR-01-T3 | 64.64 | out_of_sync (N1 15/40 G301, N2 16/40 G305-T3) | 2 | 2 | 0 | 0 | synced | PASS |
| FR-02-T3 | 118.31 | health 503, degraded [2,3], #253 & G402-T3 queued | 3 | 3 | 0 | 0 | synced | PASS |
| FR-03-T3 | 52.30 | 1-2 synced, 1-3 out_of_sync (N1 21/35 G410-T3, N3 20/35 G401) | 2 | 2 | 0 | 0 | synced | PASS |
| FR-04-T3 | 65.78 | health 503, partial (N1 #201=17/40, N2 15/40) | 3 | 3 | 0 | 0 | synced | PASS |
| FR-05-T3 | 43.49 | 503/503, mid-cp 2 active (#201=16, #293 dirty) | 0 | 0 | 2 | 0 | synced | PASS |
| FR-06-T3 | 10445.18 | 503 ECONNREFUSED, early recover 503, N3 stale 20/35 | 1 | 1 | 0 | 0 | synced | PASS |
