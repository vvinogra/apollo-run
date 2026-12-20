import { z } from 'zod';

type JsonSchema = Record<string, unknown>;

/** Where the published schema files are in the repository: the base of each schema's `$id`. An identifier; nothing fetches it. */
export const SCHEMA_ID_BASE = 'https://raw.githubusercontent.com/vvinogra/apollo-run/main/packages/runner/schemas/';

/**
 * The JSON Schema (draft 2020-12) of a zod model, as a checked-in schema file holds it. It is open:
 * no object forbids unknown fields (the models are strict only so the tests catch a field the code
 * writes and the model lacks), so a document with a field added later still validates.
 */
export function publishedJsonSchema(model: z.ZodType, meta: { file: string; title: string }): JsonSchema {
  const { $schema, description, ...rest } = z.toJSONSchema(model, {
    target: 'draft-2020-12',
    override: ({ jsonSchema }) => {
      if (jsonSchema.additionalProperties === false) delete jsonSchema.additionalProperties;
      // `format: date-time` and the field's description say it; zod's own pattern for it is 300 characters.
      if (jsonSchema.format === 'date-time') delete jsonSchema.pattern;
      // zod bounds every integer by the safe range: noise in a schema for readers.
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
    },
  }) as JsonSchema;
  return {
    $schema,
    $id: `${SCHEMA_ID_BASE}${meta.file}`,
    title: meta.title,
    description,
    ...rest,
  };
}

/** A schema file's text: two-space indentation and a final newline. */
export function schemaText(schema: JsonSchema): string {
  return `${JSON.stringify(schema, null, 2)}\n`;
}
