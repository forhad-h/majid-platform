# Plan 04: geospatial query benchmark

Produced by `make bench-geo` (tests/bench/geo-queries.ts) on the dev stack. The fleet: 100K assets, 80% clustered in 60 metro areas (half tight city centres, σ 6 km; half spread regions, σ 30 km), 20% anywhere; 12 history fixes per asset over the last hour. "dense" queries are centred on a random clustered asset. Latency is measured by the client over HTTP; server p99 is from the API's server-timing header.

## 8 concurrent clients

Run 2026-12-22T14:52:04.609Z on 4 × Intel(R) Xeon(R) Processor, Node 22.24.0.
100000 assets in Redis, 1200000 history rows; 2000 requests per query from 8 concurrent clients over HTTP (keep-alive).

| Query | p50 ms | p95 ms | p99 ms | max ms | server p99 ms | mean results | req/s |
|---|---:|---:|---:|---:|---:|---:|---:|
| near 5 km (dense) | 10.8 | 17.2 | 20.6 | 23.5 | 15.6 | 108 | 735 |
| near 5 km (anywhere) | 1.5 | 5.2 | 9.6 | 13.3 | 4.1 | 0 | 4182 |
| near 50 km (dense) | 54.1 | 79.7 | 90.8 | 129.0 | 77.9 | 996 | 146 |
| map box 3°×2° (dense) | 67.1 | 82.7 | 100.1 | 109.9 | 78.2 | 1325 | 118 |
| polygon 10 km hexagon (dense) | 27.4 | 48.9 | 56.1 | 67.2 | 49.0 | 308 | 268 |
| H3 res 7, k=2 (dense) | 19.7 | 33.5 | 42.0 | 52.4 | 35.1 | 138 | 390 |
| history: one asset, 1 h | 3.2 | 7.0 | 11.0 | 41.6 | 8.9 | 12 | 2152 |
| history: near 5 km, 1 h (dense) | 12.9 | 28.5 | 35.4 | 50.3 | 30.5 | 219 | 557 |
| history: polygon 10 km, 1 h (dense) | 22.5 | 47.1 | 60.6 | 94.2 | 48.8 | 440 | 329 |
| history: H3 res 7, k=1, 1 h (dense) | 8.3 | 15.5 | 18.4 | 23.9 | 14.3 | 140 | 911 |

## 1 client

Run 2026-12-22T14:53:51.779Z on 4 × Intel(R) Xeon(R) Processor, Node 22.24.0.
100000 assets in Redis, 1200000 history rows; 1000 requests per query from 1 concurrent clients over HTTP (keep-alive).

| Query | p50 ms | p95 ms | p99 ms | max ms | server p99 ms | mean results | req/s |
|---|---:|---:|---:|---:|---:|---:|---:|
| near 5 km (dense) | 1.9 | 5.4 | 6.4 | 10.9 | 4.6 | 105 | 380 |
| near 5 km (anywhere) | 0.7 | 1.1 | 3.4 | 6.4 | 1.0 | 0 | 1231 |
| near 50 km (dense) | 12.6 | 16.9 | 19.0 | 27.8 | 15.1 | 1008 | 85 |
| map box 3°×2° (dense) | 15.7 | 20.7 | 25.6 | 29.7 | 18.9 | 1326 | 62 |
| polygon 10 km hexagon (dense) | 5.6 | 14.3 | 17.8 | 22.0 | 14.5 | 310 | 148 |
| H3 res 7, k=2 (dense) | 2.9 | 10.0 | 11.8 | 14.3 | 10.1 | 137 | 226 |
| history: one asset, 1 h | 1.5 | 2.1 | 3.2 | 5.8 | 2.1 | 12 | 634 |
| history: near 5 km, 1 h (dense) | 5.2 | 14.5 | 16.5 | 25.0 | 14.0 | 213 | 146 |
| history: polygon 10 km, 1 h (dense) | 6.8 | 23.4 | 26.7 | 35.1 | 22.9 | 417 | 91 |
| history: H3 res 7, k=1, 1 h (dense) | 3.1 | 7.2 | 8.6 | 11.6 | 6.7 | 135 | 265 |
