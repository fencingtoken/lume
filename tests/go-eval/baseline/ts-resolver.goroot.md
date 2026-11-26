## Go navigation benchmark: ts-resolver

Corpora: goroot. Sites with stale truth skipped: 0.

### Definition by corpus

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| goroot | 488 | 477 | 9 | 0 | 2 | 0 | 97.7 | 99.6 | 0.7 | 8.9 |

### Definition by category (all corpora)

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| builtin | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 3.6 | 40.6 |
| closure-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.2 | 8.3 |
| composite-key | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.7 | 8 |
| element | 24 | 18 | 5 | 0 | 1 | 0 | 75 | 95.8 | 3.3 | 2066.7 |
| field | 24 | 23 | 1 | 0 | 0 | 0 | 95.8 | 100 | 0.2 | 3.2 |
| field-promoted | 10 | 10 | 0 | 0 | 0 | 0 | 100 | 100 | 0.8 | 5.3 |
| func-field-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 4.5 |
| generic-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.4 | 9.8 |
| generic-method | 7 | 7 | 0 | 0 | 0 | 0 | 100 | 100 | 1.1 | 8.9 |
| imported-member | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 2.3 | 24.4 |
| interface-method-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 1.3 | 4 |
| local | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 1.4 |
| method-chain | 24 | 23 | 1 | 0 | 0 | 0 | 95.8 | 100 | 1 | 6 |
| method-pointer | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 1.3 | 5.9 |
| method-promoted | 15 | 14 | 1 | 0 | 0 | 0 | 93.3 | 100 | 1.3 | 4.7 |
| method-value | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 1 | 5.4 |
| package-member | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.5 | 5.5 |
| package-qualifier | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.7 | 3.2 |
| param | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.5 | 2.9 |
| receiver | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 2.9 |
| type | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.1 | 2.9 |
| typeswitch-binding | 24 | 22 | 1 | 0 | 1 | 0 | 91.7 | 95.8 | 0.2 | 3 |

### Hover by corpus (signature agreement)

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| goroot | 488 | 440 | 44 | 4 | 0 | 0 | 90.2 | 99.2 | 0 | 0.6 |

### Implementation by category

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| impl-concrete | 24 | 0 | 0 | 0 | 0 | 24 | 0 | 0 | 0 | 0 |
| impl-interface | 24 | 0 | 0 | 0 | 0 | 24 | 0 | 0 | 0 | 0 |

### References by category

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| references | 24 | 0 | 0 | 0 | 0 | 24 | 0 | 0 | 0 | 0 |

Definition overall: 97.7% exact, 99.6% hit (exact+approx), column agrees on 476/477 exact hits.
