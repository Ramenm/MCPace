//! Outbound address policy enforced at the same resolver-to-connector handoff.
//!
//! A URL parser or a preflight DNS lookup cannot prevent DNS rebinding. ureq's
//! actual connector must receive *only* the validated socket addresses. This
//! resolver checks the complete address set returned for each connection, and
//! never passes an unchecked candidate to the transport.
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use ureq::config::Config;
use ureq::http::Uri;
use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::NextTimeout;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum OutboundProfile {
    RemotePublic,
    ExplicitLoopback,
}

#[derive(Debug, Default)]
pub(super) struct PolicyResolver;

impl Resolver for PolicyResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let authority = uri.authority().ok_or(ureq::Error::HostNotFound)?;
        // URLs with embedded user information are not a trusted authority.
        if authority.as_str().contains('@') {
            return Err(ureq::Error::HostNotFound);
        }
        let host = authority.host();
        let resolved = DefaultResolver::default().resolve(uri, config, timeout)?;
        // Reject a mixed DNS answer instead of silently discarding private
        // candidates or allowing a subsequent DNS resolution to choose them.
        validate_answers(host, resolved.iter().copied()).map_err(|_| ureq::Error::HostNotFound)?;
        Ok(resolved)
    }
}

pub(super) fn profile_for_host(host: &str) -> OutboundProfile {
    let literal = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    if literal.eq_ignore_ascii_case("localhost")
        || literal.parse::<IpAddr>().is_ok_and(is_loopback_address)
    {
        OutboundProfile::ExplicitLoopback
    } else {
        OutboundProfile::RemotePublic
    }
}

pub(crate) fn validate_answers(
    host: &str,
    addresses: impl IntoIterator<Item = SocketAddr>,
) -> Result<(), &'static str> {
    let profile = profile_for_host(host);
    let mut count = 0;
    for socket in addresses {
        count += 1;
        let valid = match profile {
            OutboundProfile::ExplicitLoopback => is_loopback_address(socket.ip()),
            OutboundProfile::RemotePublic => is_public_address(socket.ip()),
        };
        if !valid {
            return Err("outbound destination resolves to an address forbidden by policy");
        }
    }
    if count == 0 {
        Err("outbound destination returned no socket addresses")
    } else {
        Ok(())
    }
}

fn is_loopback_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_loopback())
        }
    }
}

pub(super) fn is_public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, d] = ip.octets();
    if a == 0 || a == 10 || a == 127 || a >= 224 {
        return false;
    }
    if (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 0 && c == 2)
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
    {
        return false;
    }
    // IANA 192.0.0.0/24 protocol assignments: only globally reachable
    // PCP/TURN anycast addresses .9 and .10 are permitted here.
    if a == 192 && b == 0 && c == 0 && d != 9 && d != 10 {
        return false;
    }
    true
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_public_ipv4(mapped);
    }
    let s = ip.segments();
    // The well-known NAT64 /96 embeds an IPv4 destination. Inspect those
    // bytes so metadata/private addresses cannot hide behind IPv6.
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0] {
        let v4 = Ipv4Addr::new(
            (s[6] >> 8) as u8,
            (s[6] & 0xff) as u8,
            (s[7] >> 8) as u8,
            (s[7] & 0xff) as u8,
        );
        return is_public_ipv4(v4);
    }
    // Only global unicast 2000::/3 is eligible. Exclude known reserved,
    // translated, documentation, benchmarking and protocol special blocks.
    if s[0] & 0xe000 != 0x2000
        || s[0] == 0x2002 // 6to4 embeds another potentially private IPv4 address
        || s[0] == 0x3fff // documentation prefix
        || (s[0] == 0x2001 && (s[1] == 0x0db8 || s[1] == 0x0002))
    {
        return false;
    }
    if s[0] == 0x2001 && s[1] < 0x0200 {
        // IANA 2001:0000::/23 special-purpose. Only the specifically
        // globally reachable anycast and ORCHIDv2/DET allocations here.
        return (s[1] == 1 && s[2..7] == [0, 0, 0, 0, 0] && s[7] == 1)
            || s[1] == 0x0020
            || s[1] == 0x0030;
    }
    true
}
