use super::{
    sha256::{constant_time_eq, sha256_hex},
    AuditContext, AuthenticatedPrincipal, PrincipalKind,
};

#[test]
fn sha256_matches_nist_fips_180_4_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
    assert_eq!(
        sha256_hex(&vec![b'a'; 64]),
        "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"
    );
}

#[test]
fn constant_time_eq_compares_exact_bytes() {
    assert!(constant_time_eq(b"secret-token", b"secret-token"));
    assert!(!constant_time_eq(b"secret-token", b"secret-tokeN"));
    assert!(!constant_time_eq(b"secret", b"secret-token"));
    assert!(constant_time_eq(b"", b""));
}

#[test]
fn bearer_principal_and_audit_context_never_expose_raw_token() {
    let raw_token = "super-sensitive-operator-secret-987654";
    let principal = AuthenticatedPrincipal::from_verified_bearer_token(raw_token);
    assert_eq!(principal.kind(), PrincipalKind::BearerOperator);
    assert!(principal.id().as_str().starts_with("bearer:"));
    assert!(!principal.id().as_str().contains(raw_token));
    assert!(!format!("{:?}", principal).contains(raw_token));

    let audit = AuditContext::generate(principal.id(), "POST /api/actions/repair");
    assert!(audit.correlation_id().starts_with("aud-"));
    assert_eq!(audit.principal_id(), Some(principal.id()));
    assert_eq!(audit.operation(), "POST /api/actions/repair");
    let fields = audit.safe_log_fields();
    for (_, value) in &fields {
        assert!(!value.contains(raw_token));
    }

    let audit_two = AuditContext::generate(principal.id(), "POST /api/actions/repair");
    assert_ne!(audit.correlation_id(), audit_two.correlation_id());
}

#[test]
fn local_process_principal_sanitizes_surface_label() {
    let principal = AuthenticatedPrincipal::from_local_process(4242, "stdio/local:unsafe");
    assert_eq!(principal.kind(), PrincipalKind::LocalProcess);
    assert_eq!(principal.id().as_str(), "local:stdiolocalunsafe:pid:4242");
}
