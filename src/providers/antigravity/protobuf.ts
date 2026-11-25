// The SQLite store embeds protobuf messages. Only decode fields used by the
// transcript and skip unknown scalar fields so added metadata is harmless.
export class ProtoMessage {
	private readonly fields = new Map<number, Uint8Array[]>();

	constructor(bytes: Uint8Array = new Uint8Array()) {
		let offset = 0;
		const readVarint = (skipValue = false): number => {
			let value = 0;
			for (let shift = 0; shift < 70; shift += 7) {
				const byte = bytes[offset++];
				if (byte === undefined || (shift === 63 && byte > 1)) break;
				if (!skipValue) value += (byte & 0x7f) * 2 ** shift;
				if (byte < 0x80 && Number.isSafeInteger(value)) return value;
			}
			throw new Error("Invalid protobuf varint");
		};

		while (offset < bytes.length) {
			const tag = readVarint();
			const field = Math.floor(tag / 8);
			const wireType = tag % 8;
			if (field === 0 || field > 0x1fffffff) {
				throw new Error("Invalid protobuf field number");
			}
			switch (wireType) {
				case 0:
					readVarint(true);
					break;
				case 1:
					offset += 8;
					break;
				case 2: {
					const length = readVarint();
					const end = offset + length;
					if (end > bytes.length) throw new Error("Truncated protobuf field");
					const values = this.fields.get(field) ?? [];
					values.push(bytes.subarray(offset, end));
					this.fields.set(field, values);
					offset = end;
					break;
				}
				case 5:
					offset += 4;
					break;
				default:
					throw new Error("Unsupported protobuf wire type");
			}
			if (offset > bytes.length) throw new Error("Truncated protobuf field");
		}
	}

	text(field: number): string | undefined {
		const value = this.fields.get(field)?.at(-1);
		return value && textDecoder.decode(value);
	}

	message(field: number): ProtoMessage | undefined {
		const value = this.fields.get(field)?.at(-1);
		return value && new ProtoMessage(value);
	}

	messages(field: number): ProtoMessage[] {
		return (this.fields.get(field) ?? []).map(
			(value) => new ProtoMessage(value),
		);
	}
}

const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
