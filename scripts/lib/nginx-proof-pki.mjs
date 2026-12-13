import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function run(openssl, args, cwd) {
	const result = spawnSync(openssl, args, {
		cwd,
		encoding: "utf8",
		windowsHide: true,
		timeout: 30_000,
	});
	if (result.status !== 0) {
		throw new Error(`OpenSSL failed: ${[openssl, ...args].join(" ")}\n${result.stderr || result.stdout}`);
	}
}

function write(filePath, contents) {
	fs.writeFileSync(filePath, contents, { mode: 0o600 });
}

function generateSimpleCa(openssl, root, name) {
	const key = path.join(root, `${name}.key.pem`);
	const certificate = path.join(root, `${name}.cert.pem`);
	run(openssl, [
		"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2",
		"-subj", `/CN=${name}`,
		"-addext", "basicConstraints=critical,CA:TRUE",
		"-addext", "keyUsage=critical,keyCertSign,cRLSign",
		"-keyout", key,
		"-out", certificate,
	], root);
	return { key, certificate };
}

function generateSignedCertificate(openssl, root, {
	name,
	commonName,
	ca,
	extensions,
}) {
	const key = path.join(root, `${name}.key.pem`);
	const csr = path.join(root, `${name}.csr.pem`);
	const certificate = path.join(root, `${name}.cert.pem`);
	const extFile = path.join(root, `${name}.ext.cnf`);
	write(extFile, `${extensions}\n`);
	run(openssl, [
		"req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
		"-subj", `/CN=${commonName}`,
		"-keyout", key,
		"-out", csr,
	], root);
	run(openssl, [
		"x509", "-req", "-sha256", "-days", "2",
		"-in", csr,
		"-CA", ca.certificate,
		"-CAkey", ca.key,
		"-CAcreateserial",
		"-extfile", extFile,
		"-out", certificate,
	], root);
	return { key, certificate };
}

function setupClientCa(openssl, root) {
	const dir = path.join(root, "client-ca");
	fs.mkdirSync(path.join(dir, "newcerts"), { recursive: true });
	const ca = generateSimpleCa(openssl, dir, "client-ca");
	write(path.join(dir, "index.txt"), "");
	write(path.join(dir, "serial"), "1000\n");
	write(path.join(dir, "crlnumber"), "1000\n");
	const config = path.join(dir, "openssl.cnf");
	write(config, `[ ca ]
default_ca = CA_default

[ CA_default ]
dir = ${dir}
database = $dir/index.txt
new_certs_dir = $dir/newcerts
certificate = ${ca.certificate}
private_key = ${ca.key}
serial = $dir/serial
crlnumber = $dir/crlnumber
default_md = sha256
default_days = 2
default_crl_days = 2
policy = policy_any
unique_subject = no
copy_extensions = copy

[ policy_any ]
commonName = supplied

[ client_cert ]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = clientAuth

[ wrong_eku ]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
`);
	return { ...ca, dir, config };
}

function issueClient(openssl, root, ca, name, extension) {
	const key = path.join(root, `${name}.key.pem`);
	const csr = path.join(root, `${name}.csr.pem`);
	const certificate = path.join(root, `${name}.cert.pem`);
	run(openssl, [
		"req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
		"-subj", `/CN=${name}`,
		"-keyout", key,
		"-out", csr,
	], root);
	run(openssl, [
		"ca", "-batch", "-notext", "-config", ca.config, "-extensions", extension,
		"-in", csr,
		"-out", certificate,
	], root);
	return { key, certificate };
}

export function generateNginxProofPki(root, { openssl = "openssl" } = {}) {
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const serverCa = generateSimpleCa(openssl, root, "server-ca");
	const server = generateSignedCertificate(openssl, root, {
		name: "server",
		commonName: "localhost",
		ca: serverCa,
		extensions: [
			"basicConstraints=critical,CA:FALSE",
			"keyUsage=critical,digitalSignature,keyEncipherment",
			"extendedKeyUsage=serverAuth",
			"subjectAltName=DNS:localhost,IP:127.0.0.1",
		].join("\n"),
	});
	const clientCa = setupClientCa(openssl, root);
	const validClient = issueClient(openssl, root, clientCa, "valid-client", "client_cert");
	const wrongEkuClient = issueClient(openssl, root, clientCa, "wrong-eku-client", "wrong_eku");
	const revokedClient = issueClient(openssl, root, clientCa, "revoked-client", "client_cert");
	run(openssl, ["ca", "-batch", "-config", clientCa.config, "-revoke", revokedClient.certificate], root);
	const clientCrl = path.join(root, "client-ca.crl.pem");
	run(openssl, ["ca", "-batch", "-config", clientCa.config, "-gencrl", "-out", clientCrl], root);
	const untrustedCa = generateSimpleCa(openssl, root, "untrusted-ca");
	const untrustedClient = generateSignedCertificate(openssl, root, {
		name: "untrusted-client",
		commonName: "untrusted-client",
		ca: untrustedCa,
		extensions: [
			"basicConstraints=critical,CA:FALSE",
			"keyUsage=critical,digitalSignature,keyEncipherment",
			"extendedKeyUsage=clientAuth",
		].join("\n"),
	});
	return Object.freeze({
		serverCa,
		server,
		clientCa,
		clientCrl,
		validClient,
		wrongEkuClient,
		revokedClient,
		untrustedClient,
	});
}
