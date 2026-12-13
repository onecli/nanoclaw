use base64::Engine;
use serde::Deserialize;
use std::io::{self, Read};

/// OneCLI's approval peek (`summary::BODY_PEEK`, 16 KiB). The larger reads
/// OneCLI takes for Salesforce bulk/file uploads are not mirrored: the front
/// hands over at most this prefix.
const BODY_PEEK: usize = 16 * 1024;
const MAX_INPUT: u64 = 32 * 1024;

#[derive(Deserialize)]
struct Request { host: String, method: String, path: String, content_type: Option<String>, body: String }

/// OneCLI's `strip_port`: the host the gateway matches apps against.
fn strip_port(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split_once(']').map_or(host, |(h, _)| h);
    }
    match host.rsplit_once(':') {
        Some((h, port)) if !h.contains(':') && port.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => host,
    }
}

/// Mirrors OneCLI 3.3.1 `forward.rs`: the matched app for the stripped host
/// and path, else the host itself, then `summary::summarize_request`.
fn summarize(req: Request) -> Result<summary::ApprovalSummary, Box<dyn std::error::Error>> {
    let host = strip_port(&req.host);
    let provider = apps::provider_for_host_and_path(host, &req.path).map(|(id, _)| id).unwrap_or(host);
    let body = base64::engine::general_purpose::STANDARD.decode(req.body)?;
    let body = &body[..body.len().min(BODY_PEEK)];
    Ok(summary::summarize_request(provider, &req.method, &req.path, req.content_type.as_deref(), (!body.is_empty()).then_some(body)))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().take(MAX_INPUT + 1).read_to_string(&mut input)?;
    if input.len() as u64 > MAX_INPUT { return Err("summary input too large".into()) }
    let result = summarize(serde_json::from_str(&input)?)?;
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}

#[cfg(test)]
mod parity {
    use super::*;

    fn run(host: &str, method: &str, path: &str, body: &str) -> summary::ApprovalSummary {
        summarize(Request {
            host: host.into(), method: method.into(), path: path.into(),
            content_type: Some("application/json".into()),
            body: base64::engine::general_purpose::STANDARD.encode(body),
        }).unwrap()
    }

    #[test]
    fn routes_match_upstream_summarizer() {
        let gmail = r#"{"raw":"VG86IGFAYi50ZXN0DQpTdWJqZWN0OiBUZXN0DQoNCkhlbGxv"}"#;
        for (host, method, path, provider, body) in [
            ("gmail.googleapis.com", "POST", "/gmail/v1/users/me/messages/send", "gmail", gmail),
            ("gmail.googleapis.com:443", "POST", "/gmail/v1/users/me/messages/send", "gmail", gmail),
            ("www.googleapis.com", "POST", "/gmail/v1/users/me/messages/send", "gmail", gmail),
            ("www.googleapis.com", "POST", "/calendar/v3/calendars/primary/events", "google-calendar", r#"{"summary":"Planning","start":{"dateTime":"2026-09-14T10:00:00Z"}}"#),
            ("api.github.com", "POST", "/repos/example/repo/issues/1/comments", "github", r#"{"body":"hello","token":"secret"}"#),
            // 3.x providers and summarizers.
            ("graph.microsoft.com", "POST", "/v1.0/me/sendMail", "outlook-mail", r#"{"message":{"subject":"Hi","toRecipients":[{"emailAddress":{"address":"a@b.test"}}],"body":{"content":"Hello"}}}"#),
            ("acme.zendesk.com", "PUT", "/api/v2/tickets/42", "zendesk", r#"{"ticket":{"status":"solved","comment":{"body":"Done"}}}"#),
            ("acme.my.salesforce.com", "PATCH", "/services/data/v62.0/sobjects/Contact/003xx000004TmiQAAS", "salesforce", r#"{"Title":"VP"}"#),
            ("www.googleapis.com", "POST", "/some-unknown-api/v1/resource", "www.googleapis.com", r#"{"name":"x"}"#),
            ("unknown.test", "POST", "/items", "unknown.test", r#"{"password":"secret","name":"sample"}"#),
        ] {
            let expected = summary::summarize_request(provider, method, path, Some("application/json"), Some(body.as_bytes()));
            assert_eq!(run(host, method, path, body), expected, "{host}{path}");
        }
    }

    #[test]
    fn providers_resolve_like_the_gateway() {
        assert_eq!(apps::provider_for_host_and_path("graph.microsoft.com", "/v1.0/me/sendMail").map(|p| p.0), Some("outlook-mail"));
        assert_eq!(apps::provider_for_host_and_path("acme.zendesk.com", "/api/v2/tickets/42").map(|p| p.0), Some("zendesk"));
        assert_eq!(apps::provider_for_host_and_path("www.googleapis.com", "/some-unknown-api/v1/resource"), None);
    }

    #[test]
    fn body_is_cut_to_the_peek() {
        let long = format!(r#"{{"name":"{}"}}"#, "x".repeat(BODY_PEEK * 2));
        let expected = summary::summarize_request("unknown.test", "POST", "/items", Some("application/json"), Some(&long.as_bytes()[..BODY_PEEK]));
        assert_eq!(run("unknown.test", "POST", "/items", &long), expected);
        assert_eq!(BODY_PEEK, summary::BODY_PEEK);
    }

    #[test]
    fn strips_ports_like_onecli() {
        assert_eq!(strip_port("example.com:443"), "example.com");
        assert_eq!(strip_port("example.com:8443"), "example.com");
        assert_eq!(strip_port("[::1]:443"), "::1");
        assert_eq!(strip_port("example.com"), "example.com");
    }
}
