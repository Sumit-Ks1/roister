/**
 * Case-insensitive CSV header mapping with aliases. The original header text is preserved for export.
 */

export const CANONICAL_FIELDS = {
  email: ["email", "email address", "work email", "e-mail", "business email"],
  title: ["title", "job title", "position"],
  companyName: ["company name", "organization", "company", "account name"],
  organization: ["organization"],
  companyNameForEmails: ["company name for emails"],
  companyWebsite: ["company website", "website", "domain", "company domain", "company url"],
  firstName: ["first name", "firstname", "given name"],
  lastName: ["last name", "lastname", "surname", "family name"],
  fullName: ["full name", "name"],
  companyEmployeeCount: ["company employee count", "employee count", "employees range", "# employees"],
  companySize: ["company size", "employees", "headcount", "number of employees"],
  companyIndustry: ["company industry", "industry"],
  companyIndustryTags: ["company industry tags", "industry tags", "keywords"],
  companyProducts: ["company product and services", "products and services", "company products"],
  companyDescription: ["company description", "description", "company short description"],
  companySeoDescription: ["company seo description", "seo description"],
  companyType: ["company type"],
  companyLocation: ["company location", "company address"],
  companyCountry: ["company country"],
  companyState: ["company state"],
  companyCity: ["company city"],
  companyFoundingYear: ["company founding year", "founded", "founded year"],
  companyAnnualRevenue: ["company annual revenue", "annual revenue", "revenue"],
} as const;

export type CanonicalField = keyof typeof CANONICAL_FIELDS;
export type ColumnMap = Partial<Record<CanonicalField, string>>;

export const REQUIRED_FIELDS: readonly CanonicalField[] = ["email", "title", "companyName"];
export const RECOMMENDED_FIELDS: readonly CanonicalField[] = ["companyWebsite", "firstName"];

export function normalizeHeader(h: string): string {
  return h
    .replace(/^\uFEFF/, "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** Map canonical fields to the original header names present in the file. */
export function mapColumns(headers: readonly string[]): ColumnMap {
  const byNorm = new Map<string, string>();
  for (const h of headers) {
    const n = normalizeHeader(h);
    if (!byNorm.has(n)) byNorm.set(n, h);
  }
  const out: ColumnMap = {};
  for (const [field, aliases] of Object.entries(CANONICAL_FIELDS) as [CanonicalField, readonly string[]][]) {
    for (const a of aliases) {
      const h = byNorm.get(a);
      if (h !== undefined) {
        out[field] = h;
        break;
      }
    }
  }
  return out;
}

export function missingRequired(map: ColumnMap): CanonicalField[] {
  return REQUIRED_FIELDS.filter((f) => !map[f]);
}

/** Read a canonical field from a row keyed by original headers. */
export function field(row: Record<string, unknown>, map: ColumnMap, f: CanonicalField): string {
  const h = map[f];
  if (!h) return "";
  const v = row[h];
  return v === null || v === undefined ? "" : String(v).trim();
}
