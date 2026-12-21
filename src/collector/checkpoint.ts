import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	randomUUID,
} from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const keyBytes = 32;
const nonceBytes = 12;
const tagBytes = 16;
const algorithm = "aes-256-gcm";
const options = { authTagLength: tagBytes };

function readKey(path: string) {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const info = fstatSync(fd);
		if (
			!info.isFile() ||
			(info.mode & 0o777) !== 0o600 ||
			info.size !== keyBytes
		)
			throw new Error("Expected a private 0600 checkpoint key file");
		const key = readFileSync(fd);
		if (key.length !== keyBytes)
			throw new Error("Invalid checkpoint key length");
		return key;
	} finally {
		closeSync(fd);
	}
}

// Only the store writer may initialize a key, and only before committing the SQLite format marker.
export function checkpointKey(store: string, initialize = false) {
	const path = join(store, "collection.key");
	try {
		return readKey(path);
	} catch (error) {
		if (!initialize || (error as NodeJS.ErrnoException).code !== "ENOENT")
			throw new Error("Missing or invalid checkpoint key", { cause: error });
	}
	const key = randomBytes(keyBytes);
	const tmp = join(store, `.collection-key-${randomUUID()}.part`);
	const fd = openSync(tmp, "wx", 0o600);
	try {
		fchmodSync(fd, 0o600);
		writeFileSync(fd, key);
		fsyncSync(fd);
		linkSync(tmp, path);
	} finally {
		closeSync(fd);
		rmSync(tmp);
	}
	return key;
}

export function syncCheckpointKey(store: string) {
	// Flush the sidecar name before SQLite can commit the first encrypted record.
	const fd = openSync(store, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

export function sealCheckpoint(key: Buffer, run: string, data: string) {
	const nonce = randomBytes(nonceBytes);
	const cipher = createCipheriv(algorithm, key, nonce, options);
	cipher.setAAD(Buffer.from(run));
	const dataBytes = Buffer.concat([
		cipher.update(data, "utf8"),
		cipher.final(),
	]);
	return Buffer.concat([nonce, cipher.getAuthTag(), dataBytes]);
}

export function openCheckpoint(key: Buffer, run: string, value: unknown) {
	if (!(value instanceof Uint8Array) || value.length < nonceBytes + tagBytes)
		throw new Error("Invalid checkpoint ciphertext");
	const nonce = value.subarray(0, nonceBytes);
	const tagEnd = nonceBytes + tagBytes;
	const decipher = createDecipheriv(algorithm, key, nonce, options);
	decipher.setAAD(Buffer.from(run));
	decipher.setAuthTag(value.subarray(nonceBytes, tagEnd));
	return Buffer.concat([
		decipher.update(value.subarray(tagEnd)),
		decipher.final(),
	]).toString("utf8");
}
