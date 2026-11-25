// The SQLite store embeds protobuf messages. Decode only the wire types
// needed by the transcript and skip unneeded fixed-width values.
export class ProtoMessage {
	private readonly fields = new Map<number, Uint8Array[]>();
	private readonly numbers = new Map<number, number>();

	constructor(bytes: Uint8Array = new Uint8Array()) {
		let offset = 0;
		const readVarint = (allowUnsafe = false): number => {
			let value = 0;
			for (let shift = 0; shift < 70; shift += 7) {
				const byte = bytes[offset++];
				if (byte === undefined || (shift === 63 && byte > 1)) break;
				value += (byte & 0x7f) * 2 ** shift;
				if (byte < 0x80) {
					if (Number.isSafeInteger(value)) return value;
					if (allowUnsafe) return NaN;
					break;
				}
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
				case 0: {
					const value = readVarint(true);
					if (Number.isNaN(value)) this.numbers.delete(field);
					else this.numbers.set(field, value);
					break;
				}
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

	number(field: number): number | undefined {
		return this.numbers.get(field);
	}

	texts(field: number): string[] {
		return (this.fields.get(field) ?? []).map((value) =>
			textDecoder.decode(value),
		);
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
