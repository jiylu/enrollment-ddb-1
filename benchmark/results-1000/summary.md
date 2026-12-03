# Isolation-level comparison

Each metric is the mean of its per-run values.

| Workload | VUs | Isolation level | Runs | Requests/s | Commits/s | Median ms | p95 ms | Error % | Pending |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| same-section | 10 | READ UNCOMMITTED | 3 | 204.49 | 204.49 | 44.41 | 72.56 | 0.00 | 0.00 |
| same-section | 10 | READ COMMITTED | 3 | 210.36 | 210.36 | 43.81 | 70.19 | 0.00 | 0.00 |
| same-section | 10 | REPEATABLE READ | 3 | 208.62 | 208.62 | 45.77 | 72.63 | 0.00 | 0.00 |
| same-section | 10 | SERIALIZABLE | 3 | 205.72 | 205.72 | 44.73 | 72.92 | 0.00 | 0.00 |
| same-section | 25 | READ UNCOMMITTED | 3 | 221.61 | 221.61 | 112.83 | 139.19 | 0.00 | 0.00 |
| same-section | 25 | READ COMMITTED | 3 | 223.09 | 223.09 | 112.05 | 139.38 | 0.00 | 0.00 |
| same-section | 25 | REPEATABLE READ | 3 | 212.87 | 212.87 | 117.00 | 150.25 | 0.00 | 0.00 |
| same-section | 25 | SERIALIZABLE | 3 | 219.50 | 219.50 | 113.20 | 140.32 | 0.00 | 0.00 |
| same-section | 50 | READ UNCOMMITTED | 3 | 223.83 | 223.83 | 221.96 | 262.86 | 0.00 | 0.00 |
| same-section | 50 | READ COMMITTED | 3 | 223.56 | 223.56 | 222.85 | 265.79 | 0.00 | 0.00 |
| same-section | 50 | REPEATABLE READ | 3 | 217.65 | 217.65 | 224.86 | 316.34 | 0.00 | 0.00 |
| same-section | 50 | SERIALIZABLE | 3 | 221.67 | 221.67 | 223.93 | 264.72 | 0.00 | 0.00 |
| multiple-section | 10 | READ UNCOMMITTED | 3 | 266.40 | 266.40 | 35.85 | 52.94 | 0.00 | 0.00 |
| multiple-section | 10 | READ COMMITTED | 3 | 273.54 | 273.54 | 35.21 | 47.38 | 0.00 | 0.00 |
| multiple-section | 10 | REPEATABLE READ | 3 | 287.87 | 287.87 | 33.28 | 45.47 | 0.03 | 0.00 |
| multiple-section | 10 | SERIALIZABLE | 3 | 281.90 | 281.90 | 34.17 | 46.64 | 0.03 | 0.00 |
| multiple-section | 25 | READ UNCOMMITTED | 3 | 259.24 | 259.24 | 93.42 | 123.91 | 0.00 | 0.00 |
| multiple-section | 25 | READ COMMITTED | 3 | 277.41 | 277.32 | 86.48 | 119.43 | 0.03 | 0.00 |
| multiple-section | 25 | REPEATABLE READ | 3 | 247.91 | 247.91 | 97.53 | 135.31 | 0.00 | 0.00 |
| multiple-section | 25 | SERIALIZABLE | 3 | 239.64 | 239.55 | 99.49 | 142.42 | 0.03 | 0.00 |
| multiple-section | 50 | READ UNCOMMITTED | 3 | 235.01 | 234.44 | 205.71 | 284.92 | 0.23 | 0.00 |
| multiple-section | 50 | READ COMMITTED | 3 | 235.90 | 235.64 | 205.19 | 279.41 | 0.10 | 0.00 |
| multiple-section | 50 | REPEATABLE READ | 3 | 231.87 | 231.61 | 208.38 | 289.80 | 0.10 | 0.00 |
| multiple-section | 50 | SERIALIZABLE | 3 | 235.96 | 235.42 | 206.32 | 289.50 | 0.27 | 0.00 |
