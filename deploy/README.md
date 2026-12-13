# MCPace deployment assets

Remote-edge deployment is **optional**. The local-first product binds to loopback (or a protected local socket) and does not need Nginx, a public hostname, mTLS, or an OAuth proxy.

The `edge` release profile contains the maintained Nginx generator, version-aware MCP transport profiles, portable contracts, and live Nginx/OpenSSL proof. TLS or mTLS performs network admission; it **does not create an application principal**. MCPace still validates its own bearer/OAuth credential and makes the final authorization decision.

For simpler HTTPS deployments, a maintained proxy such as **Caddy** can terminate TLS and forward to the loopback endpoint. For identity-aware multi-user environments, **Pomerium** or a comparable policy proxy may provide external authentication. Forwarded headers or certificate subjects must never be accepted as MCPace authority unless a separate, explicit trusted-proxy design binds them cryptographically and prevents direct bypass.

Operational assets belong below `deploy/`; they must not be imported by scheduler/runtime code. See `docs/reverse-proxy.md` for the currently verified Nginx contract.
