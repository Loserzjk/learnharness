/**
 * Pure, browser-safe, zero-native-dependency PKZIP archive builder.
 * Server callers may pass Node's `zlib.deflateRawSync` via `options.deflateRaw`
 * for standard DEFLATE compression; without it, entries are stored uncompressed.
 */

export interface ZipArchiveEntry {
	/** POSIX relative path inside the ZIP archive (e.g. `原子笔记/概念.md`). */
	path: string;
	/** File contents as UTF-8 string or raw bytes. */
	data: string | Uint8Array;
}

export interface BuildZipArchiveOptions {
	/** Optional raw DEFLATE compressor (e.g. `(d) => zlib.deflateRawSync(d)`). */
	deflateRaw?: (data: Uint8Array) => Uint8Array;
	/** Optional timestamp for DOS file modification time/date. */
	now?: Date;
}

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

export function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
	const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
	const month = date.getUTCMonth() + 1;
	const day = date.getUTCDate();
	const hours = date.getUTCHours();
	const minutes = date.getUTCMinutes();
	const seconds = Math.floor(date.getUTCSeconds() / 2);
	const dosTime = (hours << 11) | (minutes << 5) | seconds;
	const dosDate = ((year - 1980) << 9) | (month << 5) | day;
	return { dosTime: dosTime & 0xffff, dosDate: dosDate & 0xffff };
}

function normalizeZipEntryPath(raw: string): string {
	return raw
		.replace(/\\/g, "/")
		.replace(/^\/+/, "")
		.replace(/\/{2,}/g, "/");
}

function writeU16(view: DataView, offset: number, value: number): void {
	view.setUint16(offset, value & 0xffff, true);
}

function writeU32(view: DataView, offset: number, value: number): void {
	view.setUint32(offset, value >>> 0, true);
}

const UTF8_ENCODER = new TextEncoder();
const ZIP_UTF8_FLAG = 0x0800;

/**
 * Assemble a standard PKZIP archive from in-memory entries.
 */
export function buildZipArchive(
	entries: readonly ZipArchiveEntry[],
	options: BuildZipArchiveOptions = {},
): Uint8Array {
	const deduped = new Map<string, Uint8Array>();
	for (const entry of entries) {
		const normPath = normalizeZipEntryPath(entry.path);
		if (!normPath) continue;
		const rawBytes = typeof entry.data === "string" ? UTF8_ENCODER.encode(entry.data) : entry.data;
		deduped.set(normPath, rawBytes);
	}

	const sortedPaths = Array.from(deduped.keys()).sort((a, b) => a.localeCompare(b));
	const { dosTime, dosDate } = toDosTimeDate(options.now ?? new Date());

	interface PreparedEntry {
		nameBytes: Uint8Array;
		rawSize: number;
		compBytes: Uint8Array;
		method: number;
		crc: number;
		localHeaderOffset: number;
	}

	const prepared: PreparedEntry[] = [];
	let localOffset = 0;

	for (const relPath of sortedPaths) {
		const rawBytes = deduped.get(relPath)!;
		const nameBytes = UTF8_ENCODER.encode(relPath);
		const crc = crc32(rawBytes);

		let method = 0;
		let compBytes = rawBytes;
		if (options.deflateRaw && rawBytes.length > 0) {
			const deflated = options.deflateRaw(rawBytes);
			if (deflated.length < rawBytes.length) {
				method = 8;
				compBytes = deflated;
			}
		}

		prepared.push({
			nameBytes,
			rawSize: rawBytes.length,
			compBytes,
			method,
			crc,
			localHeaderOffset: localOffset,
		});
		localOffset += 30 + nameBytes.length + compBytes.length;
	}

	const cdStartOffset = localOffset;
	let cdSize = 0;
	for (const item of prepared) {
		cdSize += 46 + item.nameBytes.length;
	}

	const totalSize = cdStartOffset + cdSize + 22;
	const out = new Uint8Array(totalSize);
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

	// 1. Local File Headers + Compressed/Stored Data
	for (const item of prepared) {
		const off = item.localHeaderOffset;
		writeU32(view, off, 0x04034b50); // Local file header signature
		writeU16(view, off + 4, 20); // Version needed to extract (2.0)
		writeU16(view, off + 6, ZIP_UTF8_FLAG);
		writeU16(view, off + 8, item.method);
		writeU16(view, off + 10, dosTime);
		writeU16(view, off + 12, dosDate);
		writeU32(view, off + 14, item.crc);
		writeU32(view, off + 18, item.compBytes.length);
		writeU32(view, off + 22, item.rawSize);
		writeU16(view, off + 26, item.nameBytes.length);
		writeU16(view, off + 28, 0); // Extra field length
		out.set(item.nameBytes, off + 30);
		out.set(item.compBytes, off + 30 + item.nameBytes.length);
	}

	// 2. Central Directory Headers
	let cdPtr = cdStartOffset;
	for (const item of prepared) {
		writeU32(view, cdPtr, 0x02014b50); // Central file header signature
		writeU16(view, cdPtr + 4, 20); // Version made by
		writeU16(view, cdPtr + 6, 20); // Version needed to extract
		writeU16(view, cdPtr + 8, ZIP_UTF8_FLAG);
		writeU16(view, cdPtr + 10, item.method);
		writeU16(view, cdPtr + 12, dosTime);
		writeU16(view, cdPtr + 14, dosDate);
		writeU32(view, cdPtr + 16, item.crc);
		writeU32(view, cdPtr + 20, item.compBytes.length);
		writeU32(view, cdPtr + 24, item.rawSize);
		writeU16(view, cdPtr + 28, item.nameBytes.length);
		writeU16(view, cdPtr + 30, 0); // Extra field length
		writeU16(view, cdPtr + 32, 0); // File comment length
		writeU16(view, cdPtr + 34, 0); // Disk number start
		writeU16(view, cdPtr + 36, 0); // Internal file attributes
		writeU32(view, cdPtr + 38, 0); // External file attributes
		writeU32(view, cdPtr + 42, item.localHeaderOffset);
		out.set(item.nameBytes, cdPtr + 46);
		cdPtr += 46 + item.nameBytes.length;
	}

	// 3. End of Central Directory (EOCD)
	writeU32(view, cdPtr, 0x06054b50);
	writeU16(view, cdPtr + 4, 0); // Number of this disk
	writeU16(view, cdPtr + 6, 0); // Disk where central directory starts
	writeU16(view, cdPtr + 8, prepared.length);
	writeU16(view, cdPtr + 10, prepared.length);
	writeU32(view, cdPtr + 12, cdSize);
	writeU32(view, cdPtr + 16, cdStartOffset);
	writeU16(view, cdPtr + 20, 0); // ZIP file comment length

	return out;
}
