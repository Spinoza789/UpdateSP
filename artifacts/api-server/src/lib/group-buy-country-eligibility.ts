import { db, accountsTable, groupBuysTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { COUNTRY_NAME_TO_CODE, COUNTRY_CODE_TO_NAME, normalizeToCode } from "./country-utils";

interface CountryRules {
  allowedCountries?: string[] | null;
  excludedCountries?: string[] | null;
}

const names = new Map(Object.entries(COUNTRY_NAME_TO_CODE).map(([name, code]) => [name.toLowerCase(), code]));
function countryCode(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const code = normalizeToCode(value);
  return COUNTRY_CODE_TO_NAME[code] ? code : names.get(value.trim().toLowerCase()) ?? null;
}

/** Ordering eligibility, not a payment gate. Both the member and destination must qualify. */
export function groupBuyCountryError(rules: CountryRules, profile: unknown, destination: unknown): string | null {
  if (!rules.allowedCountries?.length && !rules.excludedCountries?.length) return null;
  const allowed = rules.allowedCountries?.map(countryCode) ?? [];
  const excluded = rules.excludedCountries?.map(countryCode) ?? [];
  for (const [label, value] of [["profile", profile], ["delivery", destination]] as const) {
    const code = countryCode(value);
    if (!code) return `Please ${label === "profile" ? "set a valid profile country" : "choose a valid delivery country"} before ordering from this group buy.`;
    if (allowed.length && !allowed.includes(code)) {
      return `This group buy is only available in: ${rules.allowedCountries!.join(", ")}. Your ${label} country is not allowed.`;
    }
    if (excluded.includes(code)) return `This group buy is not available in your ${label} country (${value}).`;
  }
  return null;
}

/** Re-read current restrictions and profile; existing membership is not country authorization. */
export async function groupBuyOrderCountryError(
  groupBuyId: string | null | undefined,
  username: string,
  destination: unknown,
  fallbackCountry?: unknown,
): Promise<string | null> {
  if (!groupBuyId) return null;
  const [group] = await db.select({
    allowedCountries: groupBuysTable.allowedCountries,
    excludedCountries: groupBuysTable.excludedCountries,
  }).from(groupBuysTable).where(eq(groupBuysTable.id, groupBuyId));
  if (!group) return "This group buy is not available.";
  if (!group.allowedCountries?.length && !group.excludedCountries?.length) return null;
  const [account] = await db.select({ country: accountsTable.country }).from(accountsTable)
    .where(sql`lower(ltrim(${accountsTable.telegramUsername}, '@')) = ${username.replace(/^@/, "").toLowerCase()}`);
  return groupBuyCountryError(group, account?.country, destination ?? fallbackCountry ?? account?.country);
}
