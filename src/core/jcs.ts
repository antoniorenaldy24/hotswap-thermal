/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) (`00_INDEX_INVARIANTS_GLOSSARY.md` §0.3, INV-05).
 *
 * Rules enforced:
 * - Object member names sorted lexicographically by UTF-16 code unit order (RFC 8785 §3.2.3).
 * - Undefined object properties are omitted; undefined array entries serialize as `null`.
 * - Non-finite numbers (`NaN`, `±Infinity`) throw `RangeError` (forbidden by RFC 8785).
 * - `-0` normalizes to `0`; ES2015+ `JSON.stringify` number & string serialization complies with
 *   RFC 8785 §3.2.2.2 and §3.2.2.3.
 * - Circular references throw `TypeError`.
 */

function serializeValue(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null) {
    return 'null';
  }

  const t = typeof value;
  if (t === 'boolean') {
    return value ? 'true' : 'false';
  }

  if (t === 'number') {
    const n = value as number;
    if (!Number.isFinite(n)) {
      throw new RangeError(`RFC 8785 JCS forbids non-finite number: ${String(n)}`);
    }
    // Safe integer fast-path: identical to ES2015+ JSON.stringify & RFC 8785 §3.2.2.3
    if (Number.isSafeInteger(n)) {
      return n === 0 ? '0' : String(n);
    }
    return JSON.stringify(Object.is(n, -0) ? 0 : n);
  }

  if (t === 'string') {
    return JSON.stringify(value);
  }

  if (t === 'bigint') {
    throw new TypeError('RFC 8785 JCS cannot serialize BigInt directly');
  }

  if (t === 'object') {
    const obj = value as object;

    if (ancestors.has(obj)) {
      throw new TypeError('RFC 8785 JCS detected circular reference');
    }
    ancestors.add(obj);

    try {
      // Support toJSON() per JSON semantics while guarded against self-returning toJSON() cycles
      const maybeToJson = (obj as { toJSON?: () => unknown }).toJSON;
      if (typeof maybeToJson === 'function') {
        return serializeValue(maybeToJson.call(obj), ancestors);
      }
      if (Array.isArray(obj)) {
        const len = obj.length;
        if (len === 0) return '[]';
        let out = '[';
        for (let i = 0; i < len; i++) {
          if (i > 0) out += ',';
          const el = obj[i];
          if (typeof el === 'number') {
            if (!Number.isFinite(el)) {
              throw new RangeError(`RFC 8785 JCS forbids non-finite number: ${String(el)}`);
            }
            out += Number.isSafeInteger(el)
              ? el === 0
                ? '0'
                : String(el)
              : JSON.stringify(Object.is(el, -0) ? 0 : el);
          } else if (typeof el === 'string') {
            out += JSON.stringify(el);
          } else if (el === null || el === undefined || typeof el === 'function' || typeof el === 'symbol') {
            out += 'null';
          } else if (typeof el === 'boolean') {
            out += el ? 'true' : 'false';
          } else {
            out += serializeValue(el, ancestors);
          }
        }
        return `${out}]`;
      }

      const record = obj as Record<string, unknown>;
      // UTF-16 code unit lexicographical sort (exact RFC 8785 §3.2.3 order)
      const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const parts: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        const v = record[k];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
          continue;
        }
        parts.push(`${JSON.stringify(k)}:${serializeValue(v, ancestors)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      ancestors.delete(obj);
    }
  }

  throw new TypeError(`RFC 8785 JCS cannot serialize root value of type ${t}`);
}

export function canonicalizeJson(value: unknown): string {
  return serializeValue(value, new WeakSet<object>());
}
