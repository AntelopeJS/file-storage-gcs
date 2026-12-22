function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

/** Reads the fields of a JSON object that a Google API answered. */
export class JsonObject {
  private constructor(readonly fields: ReadonlyMap<string, unknown>) {}

  /** @throws Error when the text is not a JSON object */
  static parse(text: string): JsonObject {
    const value: unknown = JSON.parse(text);
    if (!isObject(value)) throw new Error("The answer is not a JSON object");
    return new JsonObject(new Map(Object.entries(value)));
  }

  string(name: string): string | undefined {
    const value = this.fields.get(name);
    return isString(value) ? value : undefined;
  }

  number(name: string): number | undefined {
    const value = this.fields.get(name);
    return isNumber(value) ? value : undefined;
  }

  /** @throws Error when the field is missing or not a string */
  requiredString(name: string): string {
    const value = this.string(name);
    if (value === undefined)
      throw new Error(`The answer has no text field '${name}'`);
    return value;
  }

  object(name: string): JsonObject | undefined {
    const value = this.fields.get(name);
    return isObject(value)
      ? new JsonObject(new Map(Object.entries(value)))
      : undefined;
  }

  objects(name: string): JsonObject[] {
    const value = this.fields.get(name);
    return Array.isArray(value)
      ? value
          .filter(isObject)
          .map((item) => new JsonObject(new Map(Object.entries(item))))
      : [];
  }

  strings(name: string): string[] {
    const value = this.fields.get(name);
    return Array.isArray(value) ? value.filter(isString) : [];
  }

  /** Lets `JSON.stringify` write the object back whole. */
  toJSON() {
    return Object.fromEntries(this.fields);
  }

  /** The object as a map of its text fields. */
  toStrings(): Map<string, string> {
    return new Map(
      [...this.fields].flatMap(([name, value]) =>
        isString(value) ? [[name, value]] : [],
      ),
    );
  }
}
