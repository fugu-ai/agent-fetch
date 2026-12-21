# Offline discovery coverage protocol

This protocol is set before running the study for [#40](https://github.com/fugu-ai/agent-fetch/issues/40). The fixture represents a fictional public archive. Every arm uses the same snapshot, exact-origin policy, fresh store and collector. Run five replicates per arm in a rotated order with no network or credentials.

| Arm | Seeds and options |
| --- | --- |
| Links | Listing seeds with default static link extraction |
| Links + sitemap | Same seeds and `sitemap: "include"` |
| Links + feeds | Same seeds and one explicitly configured JSON Feed |
| Links + embedded | Same seeds and `embedded: true` |
| All static | Same seeds and all three options |

The inventory has 24 permitted originals and two access controls. Sixteen permitted originals are discoverable via links. Sitemaps add three distinct originals, feeds add two, and embedded state adds two. Each additional channel repeats some link URLs. One permitted original appears only after client code constructs its URL and adds it to the listing. The two access controls also appear in the HTML and test a robots exclusion and an HTML password form. Neither access control is eligible for the recall denominator or for a rendering experiment.

All arms have a maximum of 60 requests, 2 MiB of response bodies, 256 KiB per original and per listing, 32 documents, 200 edges, link depth 3, eight sitemaps, sitemap nesting depth 2, 10 seconds overall and 2 seconds per request. The delay is zero because HTTPS traffic is replayed in memory. Each run uses the real collector, scheduler, Node HTTP parser, response classification and blob store. DNS and socket I/O are replaced by fixture replay. This setup cannot measure live DNS, TLS or server delays.

For each run, record expected eligible original count, distinct inventory originals verified against URL and body digest, acquired response bytes, HTTP response body bytes charged by the collector, request count, elapsed collector wall-clock duration and the worker process peak RSS. Check every archived blob against its inventory digest. Keep per-arm miss reasons and run-level resource observations. Timing spans the full collect call, including manifest export. Peak RSS is the Node process high-water mark in KiB as reported by `process.resourceUsage()`, including runtime and preload, sampled immediately after collection. Costs are local observations for this environment.

Predeclared decision rules:

- Retain an additional static channel for this workload if it improves recall by at least one unique verified original over links, preserves every link original, and has zero content or access regressions.
- Consider a separately isolated rendering experiment only if the remaining verified JavaScript-only gap could contribute at least two unique originals and 10 percentage points of eligible coverage over all-static. A later experiment must realize both gains, add at most 20 requests and 1 MiB of response bodies, at most 1,000 ms in median elapsed time and at most 64 MiB in maximum peak RSS above all-static, preserve existing originals and respect the same access policy. This study executes no page scripts.
- Each static arm must complete within its shared collector limits, with median elapsed overhead at most 250 ms and maximum peak RSS overhead at most 32 MiB above links. An unexpected acquisition, missed expected acquisition, bad digest, request to the robots-denied original, access-control regression or accounting discrepancy fails the study.
- Flag a possible transport experiment only for an observed reproducible protocol incompatibility on an otherwise admitted URL. Access restrictions and absent discovery edges are separate reasons.
