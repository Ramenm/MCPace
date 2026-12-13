use super::outbound::{is_public_address, profile_for_host, validate_answers, OutboundProfile};
use serde_json::Value;
use std::net::{IpAddr, SocketAddr};

#[test]
fn outbound_policy_matches_shared_ip_address_corpus() {
    let corpus: Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/outbound-policy-corpus.json"
    ))
    .expect("valid outbound corpus");
    let cases = corpus["cases"].as_array().expect("address cases");
    for case in cases {
        let ip: IpAddr = case["input"]
            .as_str()
            .unwrap()
            .parse()
            .expect("valid corpus address");
        let allowed = case["allowedBy"].as_array().unwrap();
        let expected_public = allowed.iter().any(|v| v == "remote-public-only");
        let expected_local = allowed.iter().any(|v| v == "local-loopback-only");
        assert_eq!(is_public_address(ip), expected_public, "{}", case["name"]);
        let socket = SocketAddr::new(ip, 443);
        assert_eq!(
            validate_answers("example.org", [socket]).is_ok(),
            expected_public,
            "remote policy for {}",
            case["name"]
        );
        assert_eq!(
            validate_answers("localhost", [socket]).is_ok(),
            expected_local,
            "loopback policy for {}",
            case["name"]
        );
    }
}

#[test]
fn remote_dns_rebinding_and_mixed_answer_sets_fail_closed() {
    let public: SocketAddr = "8.8.8.8:443".parse().unwrap();
    let metadata: SocketAddr = "169.254.169.254:443".parse().unwrap();
    let private: SocketAddr = "10.0.0.10:443".parse().unwrap();
    let local: SocketAddr = "127.0.0.1:443".parse().unwrap();
    assert!(validate_answers("remote.example", [public]).is_ok());
    assert!(validate_answers("remote.example", [public, metadata]).is_err());
    assert!(validate_answers("remote.example", [private, public]).is_err());
    assert!(validate_answers("remote.example", [local]).is_err());
    assert!(validate_answers("remote.example", []).is_err());
    assert!(validate_answers("localhost", [local]).is_ok());
    assert!(validate_answers("localhost", [local, public]).is_err());
    assert!(validate_answers("localhost", [metadata]).is_err());
}

#[test]
fn only_explicit_loopback_origins_can_reach_localhost() {
    for host in [
        "localhost",
        "LOCALHOST",
        "127.0.0.2",
        "[::1]",
        "[::ffff:127.0.0.1]",
    ] {
        assert_eq!(
            profile_for_host(host),
            OutboundProfile::ExplicitLoopback,
            "{host}"
        );
    }
    for host in [
        "example.org",
        "localhost.example.org",
        "127.1",
        "192.168.1.1",
        "8.8.8.8",
    ] {
        assert_eq!(
            profile_for_host(host),
            OutboundProfile::RemotePublic,
            "{host}"
        );
    }
}

#[test]
fn actual_https_agent_rejects_metadata_ip_during_name_resolution() {
    let agent = super::bounded_agent(std::time::Duration::from_secs(1));
    for target in [
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.1/mcp",
        "https://[64:ff9b::a9fe:a9fe]/mcp",
    ] {
        let response = agent.get(target).call();
        assert!(
            matches!(response, Err(ureq::Error::HostNotFound)),
            "outbound connection must fail in the resolver for {target}: {response:?}"
        );
    }
}

#[test]
fn outbound_agent_never_uses_environment_http_proxy() {
    let agent = super::bounded_agent(std::time::Duration::from_secs(3));
    assert!(agent.config().proxy().is_none());
}
