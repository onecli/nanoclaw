# OneCLI approval compatibility

OneCLI's pinned local gateway is the reference for approval summaries. The Iron adapter’s NanoClaw front runs
that same implementation inside its proxy boundary. NanoClaw does not maintain
an app rule catalog or a second Gmail/MIME parser.

`upstream.json` pins the Apache-2.0 OneCLI source by commit and file checksum.
`prepare.py` downloads OneCLI's `summary` crate unchanged (sources and tests)
into `crates/summary/`, and builds `crates/apps/` from the unchanged pure
provider-registry declarations and host/path lookup functions of OneCLI's `apps`
crate plus the pure path matcher they call from its `inject` crate; OAuth,
credential injection and network code are excluded. The crate manifests pin the
versions in OneCLI's `Cargo.lock`. `main.rs` supplies only stdin/stdout
transport and resolves the provider the way OneCLI's proxy does: the app matched
for the port-stripped host and path, else the host.

The helper receives method, host, path, content type and a 16 KiB body prefix,
matching OneCLI's approval peek limit. It emits OneCLI's structured summary;
headers, credentials and raw bodies never enter NanoClaw. The proxy restores the
prefix before forwarding. Errors fail closed. OneCLI itself continues using its
native summary, and both adapters use `normalizeGatewayApprovalSummary` and the
same renderer. Application coverage and fallback behavior must match OneCLI.

Not mirrored, because they need OneCLI's policy engine or a credentialed read:
the larger body reads OneCLI takes for Salesforce bulk and file uploads, the
"Why it asks" row for secret-bearing reads, and record-name enrichment. The
front passes the path without its query string.

Build with `cargo test --locked` and `cargo build --release --locked` after
`python3 prepare.py`. The managed Iron image performs these checks automatically.
A change to the OneCLI gateway version must update this source pin and lockfile;
the Iron builder rejects a mismatched version. Upstream tests run unchanged.
