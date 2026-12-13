/** A path into a parsed YAML document, e.g. `['steps', 2, 'assert']`. */
export type FieldPath = readonly (string | number)[];

export interface SpecIssue {
  file: string;
  /** 1-based line, when known. */
  line?: number;
  /** 1-based column, when known. */
  column?: number;
  /** Dotted field path, e.g. `steps[2].assert.visible`. */
  field?: string;
  message: string;
}

/** Every loader failure: carries one or more issues, each naming file, line and field. */
export class SpecError extends Error {
  readonly issues: readonly SpecIssue[];

  constructor(issues: SpecIssue[]) {
    super(issues.map(formatIssue).join('\n'));
    this.name = 'SpecError';
    this.issues = issues;
  }

  static merge(errors: SpecError[]): SpecError {
    return new SpecError(errors.flatMap((e) => [...e.issues]));
  }
}

export function formatField(path: FieldPath): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out ? `.${seg}` : seg;
  }
  return out;
}

export function formatIssue(issue: SpecIssue): string {
  let where = issue.file;
  if (issue.line !== undefined) where += `:${issue.line}`;
  if (issue.line !== undefined && issue.column !== undefined) where += `:${issue.column}`;
  return issue.field ? `${where}: ${issue.field}: ${issue.message}` : `${where}: ${issue.message}`;
}
