## Go navigation benchmark: native(go_definition,go_hover,go_implementations,go_references)

Corpora: goroot. Sites with stale truth skipped: 0.

### Definition by corpus

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| goroot | 488 | 488 | 0 | 0 | 0 | 0 | 100 | 100 | 0.4 | 11.1 |

### Definition by category (all corpora)

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| builtin | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 6.6 | 351.8 |
| closure-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.8 | 62.1 |
| composite-key | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 2.4 | 14.6 |
| element | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 1 | 7.3 |
| field | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 1.1 | 3.7 |
| field-promoted | 10 | 10 | 0 | 0 | 0 | 0 | 100 | 100 | 0.4 | 58 |
| func-field-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 1.5 | 10.7 |
| generic-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.6 | 4.6 |
| generic-method | 7 | 7 | 0 | 0 | 0 | 0 | 100 | 100 | 0.8 | 3.1 |
| imported-member | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.4 | 1.2 |
| interface-method-call | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.4 | 0.9 |
| local | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 0.7 |
| method-chain | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 0.6 |
| method-pointer | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 0.9 |
| method-promoted | 15 | 15 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 0.8 |
| method-value | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.4 | 0.5 |
| package-member | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 0.6 |
| package-qualifier | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 0.5 |
| param | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.4 | 0.8 |
| receiver | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.3 | 0.6 |
| type | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.7 | 17 |
| typeswitch-binding | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 0.7 | 6.2 |

### Hover by corpus (signature agreement)

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| goroot | 488 | 488 | 0 | 0 | 0 | 0 | 100 | 100 | 0.8 | 3.3 |

### Implementation by category

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| impl-concrete | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 5.8 | 156.4 |
| impl-interface | 24 | 23 | 1 | 0 | 0 | 0 | 95.8 | 100 | 14.7 | 35.1 |

### References by category

| key | n | exact | approx | miss | wrong | unsup | exact% | hit% | p50 ms | p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| references | 24 | 24 | 0 | 0 | 0 | 0 | 100 | 100 | 8.1 | 816.1 |

Definition overall: 100% exact, 100% hit (exact+approx), column agrees on 488/488 exact hits.
