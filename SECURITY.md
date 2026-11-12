# Security

infgate runs on your machine, holds your provider keys and records every prompt it proxies. Its threat
model is a single trusted user on one machine, so there is no authentication: anything that can reach
`http://127.0.0.1:8484` can spend your tokens. The server refuses any host but loopback, redacts auth
headers from records, and keeps its data directory to your user.

Report a vulnerability through GitHub's private advisory form on this repository. Please do not open a
public issue for anything that reads files, spends money or exposes a key.
