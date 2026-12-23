---
status: accepted
---

# An install that faces the internet runs behind a reverse proxy, and Raaqeb does not do the proxy's job

An install anyone on the internet can reach sits behind a reverse proxy, as other self-hosted tools require. The proxy ends TLS and owns the network side of a request: how large a body may be, how long a client may take to send it or to read its answer, and how many requests and connections one address may have. Raaqeb owns what only it can judge: who sent a request, what an action costs, and what its own pages cost to render. An install reached with no proxy still works, on a private network or for a look, but a flood against it is not a fault Raaqeb fixes.

## What each side holds

- **The proxy.** The reverse proxy page of the docs carries a Caddy and an Nginx configuration, and `bun run proxy:check` runs both as written there in front of the built install. Each holds a request body at the proxy until it is whole, so a slow or stalled body never reaches Raaqeb (Caddy up to 128 KiB, past which Raaqeb refuses a stranger's from its headers); refuses a body over the size Raaqeb takes; and takes Raaqeb's answer off its hands at once, so a client that does not read holds nothing of Raaqeb's (Caddy up to 1 MiB, more than any answer a stranger can ask for); and keeps its connections to Raaqeb and uses them again, so a flood does not leave Raaqeb a closed connection to clear for every request (Nginx by an `upstream` block the file must carry, which sets how many idle connections it keeps, not how many requests are in flight). Nginx also counts posts, heartbeat and external alert monitor calls, and requests in flight, by address. Stock Caddy has no such count.
- **Raaqeb.**
  - One body limit in three sizes, judged before anything reads the body: 8 KiB at a sign-in address (`/api/auth/`), 64 KiB for any other request with no live session, 8 MiB for a live session's server function call, for the key-guarded APIs and for a heartbeat, whose route reads a kilobyte. An import's upload streams. The small size is not the proxy's to give: a server function's body and a sign-in's are parsed before either asks who sent them, a megabyte of JSON parses into about 13 MB, and no proxy can tell a session from a stranger.
  - Sign-in's rate limit is Better Auth's own, in memory, by client address and path. It runs before the request's body is read.
  - One count of attempts for what Better Auth's limiter cannot count: subscribing and a private page's password, by client, and a signed-in account's password checks, the mail it sends to an address it chose, and an account's wrong second-step codes and the codes it is mailed, by account.
  - Password tries at sign-in, by account: ten in a quarter of an hour from browsers not known for the account, refused before any hash. A browser that signed in to the account, or opened its valid reset link, is known by a cookie sealed with the install key. A proxy cannot count by account, so this is Raaqeb's.
  - The page cache (ADR-0006) and one render pace with a cap: a stranger's renders run one at a time, a gap apart, and past the waiting room the answer is 503. The answers the cache keeps and the pages it does not wait in two lines that take turns, each with a room of its own, and a refresh of an answer it holds is never refused for room: a crowd at pages rendered for each visitor, which no proxy counts, must not keep a status page that changed from showing it.
  - The refusal of a browser's post from another site, and of any request from one under `/api/auth/` except the single sign-on return, before anything counts it: a page anyone opens must not spend their address's sign-ins.
  - The security headers, and the guards on what Raaqeb itself connects to: checks and subscriber webhooks.
- **A client is its address behind the trusted proxies,** an IPv6 address by its /64, for every count Raaqeb keeps.

## Considered options

- **Support direct exposure.** Tried first: the entry counted every request by rule and client, held a budget of bodies in flight with a deadline, kept refused connections under a quota, shared a rule across an IPv6 /48, admitted heartbeats by token, kept browsers that had signed in apart from strangers, and gave each kind of page a render queue of its own. Rejected: it was more code and more tests than the pages it guarded, every part was found by attacking the part before it, and it refused real use, a heartbeat sent as a stream and an owner pressing "send test" among them. A proxy does the network side better and is already there for TLS.
- **Raise the floor of ADR-0001.** Rejected there, and a larger floor does not bound a flood either.
- **Ship a proxy inside the binary.** Rejected: it is the same code under another name, and operators already run the proxy they know.

## Consequences

- A flood that needs an install reached with no proxy is a documented limit, not a defect: the docs page says what the proxy covers and what it does not.
- A count per account stays Raaqeb's own, since a proxy sees addresses and not which account a password is tried at: an account takes ten password tries in a quarter of an hour from browsers not known for it, whatever addresses they come from, and its wrong second-step codes are counted per account too. A browser that signed in before, or opened a valid reset link, carries a cookie that exempts it from that count and raises its ceiling on its address's count from 3 to 12 in a row less than ten seconds apart, since Better Auth's time starts again at each request it allows: one count for the address, which known browsers behind it share. So guessing keeps no known browser out; a new browser is kept out until it opens a reset link. Reset links are mailed five to an account in an hour, the time a link lasts, since anyone who knows an address can ask; past it the answer is the same and nothing is mailed.
- Behind stock Caddy nothing counts requests by address but Raaqeb's own limits. An operator who needs a count at the proxy uses Nginx, or a Caddy built with a rate limit module.
- Behind a proxy Raaqeb does not trust, every visitor has the proxy's address and shares one count, so someone who keeps sending sign-ins keeps every new browser out. A live session keeps working, a known browser still signs in, and a reset link from `raaqeb reset-password` makes the browser that opens it known; the setup check page says so, and the way out is to set the trusted proxies.
- A change to either configuration on the docs page is a change to what `bun run proxy:check` runs.
