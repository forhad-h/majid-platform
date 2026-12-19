# Plan 04 geospatial query benchmark (WIP, raw local runs)

## 8 concurrent clients

Run 2026-12-19T11:47:29.651Z on 4 × Intel(R) Xeon(R) Processor, Node 22.24.0.
100000 assets in Redis, 1200000 history rows; 2000 requests per query from 8 concurrent clients over HTTP (keep-alive).

| Query | p50 ms | p95 ms | p99 ms | max ms | server p99 ms | mean results | req/s |
|---|---:|---:|---:|---:|---:|---:|---:|
| near 5 km (dense) | 10.1 | 15.8 | 19.5 | 20.9 | 14.0 | 108 | 786 |
| near 5 km (anywhere) | 1.3 | 4.9 | 7.6 | 13.7 | 4.4 | 0 | 4681 |
| near 50 km (dense) | 46.6 | 65.3 | 75.1 | 93.3 | 61.8 | 996 | 171 |
| map box 3°×2° (dense) | 56.9 | 68.1 | 76.5 | 88.3 | 64.4 | 1325 | 139 |
| polygon 10 km hexagon (dense) | 22.5 | 39.9 | 45.7 | 48.9 | 39.3 | 308 | 329 |
| H3 res 7, k=2 (dense) | 16.3 | 27.5 | 33.4 | 39.7 | 28.5 | 138 | 475 |
| history: one asset, 1 h | 3.4 | 7.1 | 11.5 | 36.0 | 6.6 | 12 | 2059 |
| history: near 5 km, 1 h (dense) | 12.8 | 26.5 | 34.4 | 50.7 | 30.0 | 219 | 572 |
| history: polygon 10 km, 1 h (dense) | 21.7 | 44.7 | 55.3 | 68.1 | 45.0 | 440 | 342 |
| history: H3 res 7, k=1, 1 h (dense) | 8.6 | 14.7 | 18.5 | 26.5 | 15.4 | 140 | 895 |

## 1 client

Run 2026-12-19T11:50:07.305Z on 4 × Intel(R) Xeon(R) Processor, Node 22.24.0.
100000 assets in Redis, 1200000 history rows; 1000 requests per query from 1 concurrent clients over HTTP (keep-alive).

| Query | p50 ms | p95 ms | p99 ms | max ms | server p99 ms | mean results | req/s |
|---|---:|---:|---:|---:|---:|---:|---:|
| near 5 km (dense) | 1.9 | 5.0 | 5.9 | 13.5 | 4.4 | 105 | 391 |
| near 5 km (anywhere) | 0.8 | 1.1 | 2.9 | 5.5 | 0.7 | 0 | 1174 |
| near 50 km (dense) | 11.4 | 15.3 | 18.0 | 45.7 | 13.6 | 1008 | 93 |
| map box 3°×2° (dense) | 12.2 | 14.8 | 17.2 | 22.9 | 13.1 | 1326 | 80 |
| polygon 10 km hexagon (dense) | 4.6 | 11.3 | 12.9 | 19.7 | 10.2 | 310 | 182 |
| H3 res 7, k=2 (dense) | 2.4 | 8.8 | 9.9 | 16.4 | 8.3 | 137 | 257 |
| history: one asset, 1 h | 1.8 | 2.4 | 4.1 | 7.8 | 2.2 | 12 | 541 |
| history: near 5 km, 1 h (dense) | 4.1 | 11.7 | 12.6 | 14.5 | 10.6 | 213 | 175 |
| history: polygon 10 km, 1 h (dense) | 5.0 | 19.0 | 19.9 | 22.5 | 16.9 | 417 | 108 |
| history: H3 res 7, k=1, 1 h (dense) | 2.5 | 5.6 | 6.4 | 7.1 | 5.3 | 135 | 332 |
