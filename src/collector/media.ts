import { mime } from "../extraction/classify.js";

// File hints are only for scheduling. Never infer playability from a prefix.
export function mediaHint(url: string) {
	const path = new URL(url).pathname.toLowerCase();
	if (path.endsWith(".mp4")) return "video/mp4";
	if (path.endsWith(".wav")) return "audio/wav";
	if (path.endsWith(".mp3")) return "audio/mpeg";
}

export function matchesMedia(
	type: string,
	header: string,
	prefix: Buffer,
	bytes: number,
) {
	if (mime(header) !== type) return false;
	const tag = (offset: number, value: string) =>
		prefix.toString("latin1", offset, offset + value.length) === value;
	switch (type) {
		case "audio/wav": {
			if (
				prefix.length < 44 ||
				!tag(0, "RIFF") ||
				!tag(8, "WAVE") ||
				prefix.readUInt32LE(4) + 8 !== bytes
			)
				return false;
			let format = false;
			for (let i = 12; i + 8 <= prefix.length; ) {
				const size = prefix.readUInt32LE(i + 4);
				if (i + 8 + size > bytes) return false;
				if (tag(i, "fmt ")) format = size >= 16;
				if (tag(i, "data")) return format && size > 0;
				i += 8 + size + (size % 2);
			}
			return false;
		}
		case "audio/mpeg": {
			if (
				prefix.length < 10 ||
				!tag(0, "ID3") ||
				![2, 3, 4].includes(prefix[3])
			)
				return false;
			// The four ID3 size bytes each carry seven bits. Require data after the tag.
			let size = 0;
			for (const b of prefix.subarray(6, 10)) {
				if (b >= 128) return false;
				size = size * 128 + b;
			}
			let frame = 10 + size;
			if (prefix[3] === 4 && prefix[5] & 0x10) {
				if (
					!tag(frame, "3DI") ||
					!prefix.subarray(frame + 3, frame + 10).equals(prefix.subarray(3, 10))
				)
					return false;
				frame += 10;
			}
			// Require an MPEG Layer III header after the tag, within the bounded prefix.
			if (frame + 4 > prefix.length || prefix[frame] !== 0xff) return false;
			const flags = prefix[frame + 1],
				rates = prefix[frame + 2];
			return (
				(flags & 0xe6) === 0xe2 &&
				(flags & 0x18) !== 0x08 &&
				(rates & 0xf0) !== 0xf0 &&
				(rates & 0x0c) !== 0x0c
			);
		}
		case "video/mp4": {
			// WHATWG MIME Sniffing §6.2.1. Skip the minor version between brands.
			if (prefix.length < 16 || !tag(4, "ftyp")) return false;
			const size = prefix.readUInt32BE(0);
			if (size < 16 || size >= bytes || size > prefix.length || size % 4)
				return false;
			for (let i = 8; i < size; i += 4)
				if (i !== 12 && tag(i, "mp4")) return true;
		}
	}
	return false;
}
