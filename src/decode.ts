/**
 * Runtime narrowing of untrusted JSON (configuration, event payloads, GitHub
 * API responses and the clippy contract).
 *
 * Every decoder takes `unknown` and either throws or returns its input
 * narrowed to the checked type. Object decoders narrow the input in place
 * through assertion functions instead of copying it, so a decoded value keeps
 * its identity and any fields the action does not read, and each decoded type
 * is derived from the checks that produced it rather than written separately.
 */

/**
 * Checks one value and returns it narrowed.
 *
 * @param value - The untrusted value.
 * @param path - Location of the value, used in error messages.
 * @returns The same value, typed by what was checked.
 * @throws Error when the value does not have the expected shape.
 */
export type Decoder<T> = (value: unknown, path: string) => T;

/**
 * Reads `value?.[key]` without trusting `value`: a missing parent or a
 * primitive yields undefined, so a missing field reports its own path.
 *
 * @param value - Any value.
 * @param key - Property name.
 * @returns The property, or undefined when `value` is not an object.
 */
export function property(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

/**
 * Asserts that `value[key]` passes `decode`.
 *
 * @param value - The parent value; it does not need to be an object, so the
 *   error names the missing field rather than its parent.
 * @param key - The required field.
 * @param path - Location of the field, used in error messages.
 * @param decode - Check for the field value.
 * @throws Error from `decode` when the field is missing or malformed.
 */
export function field<K extends string, T>(value: unknown, key: K, path: string, decode: Decoder<T>): asserts value is Record<K, T> {
  decode(property(value, key), path);
}

/**
 * Asserts that `value[key]` is absent (undefined) or passes `decode`.
 *
 * @param value - The parent value.
 * @param key - The optional field.
 * @param path - Location of the field, used in error messages.
 * @param decode - Check applied when the field is present.
 * @throws Error from `decode` when the field is present and malformed.
 */
export function optionalField<K extends string, T>(value: unknown, key: K, path: string, decode: Decoder<T>): asserts value is { [P in K]?: T | undefined } {
  const item = property(value, key);
  if (item !== undefined) decode(item, path);
}

/**
 * Asserts that `value` is a non-null object (arrays included).
 *
 * @throws Error naming `path` otherwise.
 */
export function requireObject(value: unknown, path: string): asserts value is object {
  if (typeof value !== "object" || value === null) throw new Error(`${path} must be an object`);
}

/** Accepts any string, including an empty one. */
export const string: Decoder<string> = (value, path) => {
  if (typeof value !== "string") throw new Error(`${path} must be a string`);
  return value;
};

/** Accepts any finite or non-finite number. */
export const number: Decoder<number> = (value, path) => {
  if (typeof value !== "number") throw new Error(`${path} must be a number`);
  return value;
};

/** Accepts `true` or `false`. */
export const boolean: Decoder<boolean> = (value, path) => {
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  return value;
};

/** Accepts anything; used for fields the code only tests for truthiness. */
export const unknownValue: Decoder<unknown> = (value) => value;

/**
 * Extends a decoder to also accept `null`.
 *
 * @param decode - Check for non-null values.
 * @returns A decoder for `T | null`.
 */
export function nullable<T>(decode: Decoder<T>): Decoder<T | null> {
  return (value, path) => (value === null ? null : decode(value, path));
}

/**
 * `Array.isArray` for an untrusted value, narrowing to `unknown[]` so the
 * elements still have to be checked.
 */
export function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/**
 * Decodes an array element by element.
 *
 * @param decode - Check for each element; element paths are `path[index]`.
 * @returns A decoder that returns the elements as decoded, in order.
 * @throws Error when the value is not an array or an element is malformed.
 */
export function arrayOf<T>(decode: Decoder<T>): Decoder<T[]> {
  return (value, path) => {
    if (!isUnknownArray(value)) throw new Error(`${path} must be an array`);
    return value.map((item, index) => decode(item, `${path}[${index}]`));
  };
}
