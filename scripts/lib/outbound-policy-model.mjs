const POLICY_ALLOWED_CLASSES = Object.freeze({
	"local-loopback-only": new Set(["loopback"]),
	"remote-public-only": new Set(["public"]),
	"private-network-explicit": new Set(["private", "unique-local"]),
});

export class OutboundPolicyModelError extends Error {
	constructor(code, message, details = {}) {
		super(message);
		this.name = "OutboundPolicyModelError";
		this.code = code;
		Object.assign(this, details);
	}
}

function invalidAddress(input, detail = "address is not a strict IPv4 or IPv6 literal") {
	return new OutboundPolicyModelError(
		"INVALID_ADDRESS",
		`invalid outbound address ${JSON.stringify(input)}: ${detail}`,
		{ input },
	);
}

function parseIpv4(input) {
	if (typeof input !== "string" || input.length === 0 || input.trim() !== input) {
		throw invalidAddress(input);
	}
	const parts = input.split(".");
	if (parts.length !== 4) throw invalidAddress(input);
	const octets = parts.map((part) => {
		if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) throw invalidAddress(input);
		const value = Number(part);
		if (!Number.isInteger(value) || value < 0 || value > 255) throw invalidAddress(input);
		return value;
	});
	return {
		octets,
		canonical: octets.join("."),
	};
}

function classifyIpv4Octets(octets) {
	const [a, b, c, d] = octets;
	if (a === 0 && b === 0 && c === 0 && d === 0) return "unspecified";
	if (a === 0) return "reserved";
	if (a === 127) return "loopback";
	if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
		return "private";
	}
	if (a === 169 && b === 254) return "link-local";
	if (a === 100 && b >= 64 && b <= 127) return "shared";
	if (
		(a === 192 && b === 0 && c === 2) ||
		(a === 198 && b === 51 && c === 100) ||
		(a === 203 && b === 0 && c === 113)
	) {
		return "documentation";
	}
	if (a === 198 && (b === 18 || b === 19)) return "benchmark";
	if (a === 192 && b === 0 && c === 0 && (d === 9 || d === 10)) return "public";
	if (
		(a === 192 && b === 0 && c === 0) ||
		(a === 192 && b === 88 && c === 99)
	) {
		return "reserved";
	}
	if (a >= 224 && a <= 239) return "multicast";
	if (a === 255 && b === 255 && c === 255 && d === 255) return "broadcast";
	if (a >= 240) return "reserved";
	return "public";
}

function ipv4FromSegments(high, low) {
	return [high >>> 8, high & 0xff, low >>> 8, low & 0xff];
}

function parseIpv6(input) {
	if (
		typeof input !== "string" ||
		input.length === 0 ||
		input.trim() !== input ||
		input.includes("%") ||
		input.startsWith("[") ||
		input.endsWith("]")
	) {
		throw invalidAddress(input);
	}

	let expandedInput = input;
	if (expandedInput.includes(".")) {
		const separator = expandedInput.lastIndexOf(":");
		if (separator < 0) throw invalidAddress(input);
		let ipv4;
		try {
			ipv4 = parseIpv4(expandedInput.slice(separator + 1));
		} catch (error) {
			if (error instanceof OutboundPolicyModelError) throw invalidAddress(input);
			throw error;
		}
		const [a, b, c, d] = ipv4.octets;
		const high = ((a << 8) | b).toString(16);
		const low = ((c << 8) | d).toString(16);
		expandedInput = `${expandedInput.slice(0, separator)}:${high}:${low}`;
	}

	const compressionParts = expandedInput.split("::");
	if (compressionParts.length > 2) throw invalidAddress(input);
	const hasCompression = compressionParts.length === 2;
	const parseSide = (side) => {
		if (side === "") return [];
		const parts = side.split(":");
		if (parts.some((part) => !/^[0-9a-fA-F]{1,4}$/u.test(part))) {
			throw invalidAddress(input);
		}
		return parts.map((part) => Number.parseInt(part, 16));
	};
	const left = parseSide(compressionParts[0]);
	const right = parseSide(hasCompression ? compressionParts[1] : "");
	let segments;
	if (hasCompression) {
		const omitted = 8 - left.length - right.length;
		if (omitted < 1) throw invalidAddress(input);
		segments = [...left, ...Array(omitted).fill(0), ...right];
	} else {
		if (left.length !== 8) throw invalidAddress(input);
		segments = left;
	}
	if (segments.length !== 8) throw invalidAddress(input);
	return { segments, canonical: canonicalIpv6(segments) };
}

function canonicalIpv6(segments) {
	let bestStart = -1;
	let bestLength = 0;
	for (let index = 0; index < segments.length; ) {
		if (segments[index] !== 0) {
			index += 1;
			continue;
		}
		let end = index + 1;
		while (end < segments.length && segments[end] === 0) end += 1;
		const length = end - index;
		if (length >= 2 && length > bestLength) {
			bestStart = index;
			bestLength = length;
		}
		index = end;
	}

	if (bestStart === -1) return segments.map((value) => value.toString(16)).join(":");
	const left = segments
		.slice(0, bestStart)
		.map((value) => value.toString(16))
		.join(":");
	const right = segments
		.slice(bestStart + bestLength)
		.map((value) => value.toString(16))
		.join(":");
	if (left === "" && right === "") return "::";
	if (left === "") return `::${right}`;
	if (right === "") return `${left}::`;
	return `${left}::${right}`;
}

function allZero(segments, start = 0, end = segments.length) {
	for (let index = start; index < end; index += 1) {
		if (segments[index] !== 0) return false;
	}
	return true;
}

function classifyIpv6Segments(segments) {
	if (allZero(segments)) return { class: "unspecified" };
	if (allZero(segments, 0, 7) && segments[7] === 1) return { class: "loopback" };

	if (allZero(segments, 0, 5) && segments[5] === 0xffff) {
		const mappedOctets = ipv4FromSegments(segments[6], segments[7]);
		return {
			class: classifyIpv4Octets(mappedOctets),
			mappedFrom: mappedOctets.join("."),
		};
	}

	// The well-known NAT64 prefix carries the IPv4 destination in the final
	// 32 bits. Classify the embedded address so mapped metadata/private targets
	// cannot become "public" merely by changing address family.
	if (
		segments[0] === 0x0064 &&
		segments[1] === 0xff9b &&
		allZero(segments, 2, 6)
	) {
		const translatedOctets = ipv4FromSegments(segments[6], segments[7]);
		return {
			class: classifyIpv4Octets(translatedOctets),
			translatedFrom: translatedOctets.join("."),
		};
	}

	const first = segments[0];
	if ((first & 0xfe00) === 0xfc00) return { class: "unique-local" };
	if ((first & 0xffc0) === 0xfe80) return { class: "link-local" };
	if ((first & 0xffc0) === 0xfec0) return { class: "reserved" };
	if ((first & 0xff00) === 0xff00) return { class: "multicast" };

	if (
		first === 0x0064 &&
		segments[1] === 0xff9b &&
		segments[2] === 0x0001
	) {
		return { class: "reserved" };
	}
	if (first === 0x0100 && allZero(segments, 1, 4)) return { class: "reserved" };
	if (
		first === 0x0100 &&
		segments[1] === 0 &&
		segments[2] === 0 &&
		segments[3] === 1
	) {
		return { class: "reserved" };
	}
	if (allZero(segments, 0, 6)) return { class: "reserved" };

	if (first === 0x2001 && segments[1] === 0x0db8) {
		return { class: "documentation" };
	}
	if (first === 0x3fff && (segments[1] & 0xf000) === 0) {
		return { class: "documentation" };
	}
	if (first === 0x2002) return { class: "reserved" };

	if (first === 0x2001 && segments[1] <= 0x01ff) {
		const second = segments[1];
		const exactProtocolAnycast =
			second === 1 &&
			allZero(segments, 2, 7) &&
			segments[7] >= 1 &&
			segments[7] <= 3;
		const amt = second === 3;
		const as112 = second === 4 && segments[2] === 0x0112;
		const orchidV2 = second >= 0x20 && second <= 0x2f;
		const det = second >= 0x30 && second <= 0x3f;
		if (exactProtocolAnycast || amt || as112 || orchidV2 || det) {
			return { class: "public" };
		}
		if (second === 2) return { class: "benchmark" };
		return { class: "reserved" };
	}

	// Global unicast is 2000::/3. Everything else that has not been handled
	// above is conservatively treated as special/reserved.
	if ((first & 0xe000) === 0x2000) return { class: "public" };
	return { class: "reserved" };
}

export function classifyIpAddress(input) {
	if (typeof input !== "string") throw invalidAddress(input);
	if (input.includes(":")) {
		const parsed = parseIpv6(input);
		const classification = classifyIpv6Segments(parsed.segments);
		return Object.freeze({
			family: "ipv6",
			canonical: parsed.canonical,
			class: classification.class,
			...(classification.mappedFrom ? { mappedFrom: classification.mappedFrom } : {}),
			...(classification.translatedFrom
				? { translatedFrom: classification.translatedFrom }
				: {}),
		});
	}
	const parsed = parseIpv4(input);
	return Object.freeze({
		family: "ipv4",
		canonical: parsed.canonical,
		class: classifyIpv4Octets(parsed.octets),
	});
}

function policyFor(policyId) {
	const allowed = POLICY_ALLOWED_CLASSES[policyId];
	if (!allowed) {
		throw new OutboundPolicyModelError(
			"UNKNOWN_POLICY",
			`unknown outbound policy ${JSON.stringify(policyId)}`,
			{ policyId },
		);
	}
	return allowed;
}

export function evaluateAddress(policyId, input) {
	const allowedClasses = policyFor(policyId);
	const classification = classifyIpAddress(input);
	const allowed = allowedClasses.has(classification.class);
	return Object.freeze({
		policyId,
		allowed,
		reason: allowed
			? `${policyId} permits ${classification.class} destinations`
			: `${policyId} denies ${classification.class} destinations`,
		classification,
	});
}

function validateMaxAnswers(maxAnswers) {
	if (!Number.isSafeInteger(maxAnswers) || maxAnswers < 1 || maxAnswers > 256) {
		throw new OutboundPolicyModelError(
			"INVALID_ANSWER_LIMIT",
			"maxAnswers must be an integer between 1 and 256",
			{ maxAnswers },
		);
	}
}

export function validateResolvedAddresses({
	policyId,
	addresses,
	maxAnswers = 16,
}) {
	policyFor(policyId);
	validateMaxAnswers(maxAnswers);
	if (!Array.isArray(addresses)) {
		throw new OutboundPolicyModelError(
			"INVALID_ANSWER_SET",
			"resolved addresses must be an array",
			{ addresses },
		);
	}
	if (addresses.length === 0) {
		throw new OutboundPolicyModelError(
			"EMPTY_ANSWER_SET",
			"resolver returned no addresses",
			{ policyId },
		);
	}
	if (addresses.length > maxAnswers) {
		throw new OutboundPolicyModelError(
			"TOO_MANY_ANSWERS",
			`resolver returned ${addresses.length} addresses, maximum is ${maxAnswers}`,
			{ policyId, answerCount: addresses.length, maxAnswers },
		);
	}

	const decisions = addresses.map((address) => evaluateAddress(policyId, address));
	const denied = decisions.filter((decision) => !decision.allowed);
	if (denied.length > 0) {
		throw new OutboundPolicyModelError(
			"DENIED_ADDRESS",
			`${policyId} denied ${denied.length} of ${decisions.length} resolved addresses`,
			{
				policyId,
				denied: denied.map((decision) => decision.classification),
			},
		);
	}

	const seen = new Set();
	const validated = [];
	for (const decision of decisions) {
		const address = decision.classification;
		const key = `${address.family}:${address.canonical}`;
		if (seen.has(key)) continue;
		seen.add(key);
		validated.push(address);
	}
	const classificationCounts = {};
	for (const address of validated) {
		classificationCounts[address.class] = (classificationCounts[address.class] ?? 0) + 1;
	}
	return Object.freeze({
		policyId,
		addresses: Object.freeze(validated),
		classificationCounts: Object.freeze(classificationCounts),
	});
}

export const OUTBOUND_POLICY_IDS = Object.freeze(Object.keys(POLICY_ALLOWED_CLASSES));
