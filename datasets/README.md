# MCPace classification datasets

The `lab` artifact contains the **extended classification corpus** used to evaluate server metadata, evidence quality, runtime type, state/effect classes, and conservative concurrency policy.

The extended corpus is **not required to run MCPace**. Runtime decisions use code, schemas, operator configuration, and evidence collected for the configured server. Large random sweeps and review records are research inputs, not executable configuration.

The intended split is:

- a small **golden corpus** for fast regression tests;
- a versioned extended dataset with schema and checksum;
- scheduled research/evaluation jobs that consume the extended dataset;
- reviewed rule changes that enter the core through normal code review and tests.

Do not execute untrusted packages merely to populate the corpus. Metadata acquisition and safe probes must remain bounded and non-authoritative.
